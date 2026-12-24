/**
 * Goal stall guard.
 *
 * A goal round that ends while the model waits on a human would otherwise be
 * pulled again by the goal round driver with no answer in context, looping
 * the model on a decision only the user can make.
 *
 * The plugin watches the durable session event stream and escalates through
 * two signal tiers, both gated on a completed turn, an active goal, and no
 * human `user`-kind message during the turn:
 *
 * 1. Strong signal — an `ask_user_question` that was cancelled or aborted
 *    (no answer). First hit: one nudge through `agent.followup()` telling the
 *    model to self-block via `update_goal`. `stallRounds` consecutive hits:
 *    the goal is blocked directly through the goal service.
 * 2. Report signal — a turn with no tool calls at all (a pure report to the
 *    user, the shape of "I need you to decide X" written in plain text). The
 *    first such turn gets a self-report nudge asking the model to say whether
 *    it is waiting; `reportTurns` consecutive report turns block the goal.
 *
 * Ordinary working rounds (tool calls present) reset the report tier,
 * answered questions and human messages reset both, and a user-aborted turn
 * (`reason.kind: 'aborted'`) resets everything because the user is present.
 * Auto-blocking goes through `ctx.goals.block`, so the round driver stops and
 * the durable `goal/change` event carries a reason the user can read and
 * resume from. Nudge messages carry source kind `goal-stall-guard`.
 *
 * @param {object} ctx - host-level plugin context.
 * @param {object} [config] - the entry's `config` block (enabled, stallRounds, reportTurns, nudge).
 * @returns {() => void} disposer removing both listeners.
 */
export const inject = ['goals', 'agents']

const QUESTION_NUDGE_TEXT =
  'Your previous ask_user_question ended without an answer, and no user message has arrived since. '
  + 'If that decision blocks this goal\'s progress, call update_goal with action "blocked" now and state '
  + 'the exact decision you need in blocked_reason; do not attempt further workarounds across rounds. '
  + 'If you can proceed safely without the answer, state the assumption you are making explicitly and continue. '
  + 'For any question that requires a human answer, use ask_user_question rather than plain text.'

const REPORT_NUDGE_TEXT =
  'You ended this goal round with a report and no tool work, and no user message has arrived. '
  + 'If you are waiting on a human decision, call update_goal with action "blocked" now and state the exact '
  + 'decision you need in blocked_reason. If the goal is complete, call update_goal with action "complete". '
  + 'Otherwise continue with concrete work; use ask_user_question (not plain text) for any question that '
  + 'needs a human answer.'

function resolveConfig(raw) {
  const config = raw ?? {}
  const enabled = config.enabled === undefined ? true : config.enabled
  const stallRounds = config.stallRounds === undefined ? 2 : config.stallRounds
  const reportTurns = config.reportTurns === undefined ? 2 : config.reportTurns
  const nudge = config.nudge === undefined ? true : config.nudge
  if (typeof enabled !== 'boolean') throw new TypeError('goal-stall-guard config.enabled must be a boolean')
  if (!Number.isInteger(stallRounds) || stallRounds < 1) {
    throw new TypeError('goal-stall-guard config.stallRounds must be a positive integer')
  }
  if (!Number.isInteger(reportTurns) || reportTurns < 1) {
    throw new TypeError('goal-stall-guard config.reportTurns must be a positive integer')
  }
  if (typeof nudge !== 'boolean') throw new TypeError('goal-stall-guard config.nudge must be a boolean')
  return { enabled, stallRounds, reportTurns, nudge }
}

function summarizeQuestion(argumentsJson) {
  try {
    const parsed = JSON.parse(argumentsJson)
    const question = Array.isArray(parsed?.questions) ? parsed.questions[0] : undefined
    if (question?.question === undefined) return 'an unresolved user question'
    return `Unanswered question: ${String(question.question).slice(0, 200)}`
  } catch {
    return 'an unresolved user question'
  }
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  const state = new Map()
  const stateFor = (sessionId) => {
    let s = state.get(sessionId)
    if (s === undefined) {
      s = {
        openQuestion: undefined,
        openQuestionText: undefined,
        unansweredThisTurn: false,
        humanThisTurn: false,
        toolCallsThisTurn: 0,
        stalls: 0,
        stallNudged: false,
        reportTurns: 0,
        reportNudged: false,
      }
      state.set(sessionId, s)
    }
    return s
  }

  function nudge(agent, text) {
    const message = {
      id: crypto.randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'goal-stall-guard' },
    }
    try {
      agent.followup(message)
    } catch (error) {
      ctx.logger.warn(`goal-stall-guard: could not queue nudge for agent "${agent.id}": ${String(error)}`)
    }
  }

  function blockGoal(agent, goal, message) {
    try {
      ctx.goals.block(agent, { id: goal.id, revision: goal.revision }, {
        code: 'awaiting-user-decision',
        message,
      })
    } catch (error) {
      ctx.logger.warn(`goal-stall-guard: could not block goal for agent "${agent.id}": ${String(error)}`)
    }
  }

  const stopEvent = ctx.on('session/event', (session, event) => {
    const s = stateFor(session.id)
    switch (event.type) {
      case 'turn/start':
        s.unansweredThisTurn = false
        s.humanThisTurn = false
        s.toolCallsThisTurn = 0
        break
      case 'user/message':
        if (event.data?.source?.kind === 'user') s.humanThisTurn = true
        break
      case 'tool/call':
        s.toolCallsThisTurn += 1
        if (event.data?.name === 'ask_user_question') {
          s.openQuestion = { callId: event.data.callId, text: summarizeQuestion(event.data.arguments) }
        }
        break
      case 'tool/result': {
        const callId = event.data?.message?.source?.callId
        if (s.openQuestion !== undefined && callId === s.openQuestion.callId) {
          if (event.data?.message?.isError === true) s.unansweredThisTurn = true
          s.openQuestionText = s.openQuestion.text
          s.openQuestion = undefined
        }
        break
      }
      case 'turn/end': {
        if (event.data?.reason?.kind === 'aborted') {
          s.stalls = 0
          s.stallNudged = false
          s.reportTurns = 0
          s.reportNudged = false
          break
        }
        if (event.data?.reason?.kind !== 'completed') break
        if (s.humanThisTurn) {
          s.stalls = 0
          s.stallNudged = false
          s.reportTurns = 0
          s.reportNudged = false
          break
        }
        const agent = ctx.agents.get(session.id)
        if (agent === undefined) break
        const goal = ctx.goals.get(agent)
        if (goal === undefined || goal.phase !== 'active') break
        if (s.unansweredThisTurn) {
          s.stalls += 1
          s.reportTurns = 0
          s.reportNudged = false
          if (s.stalls >= config.stallRounds) {
            blockGoal(agent, goal,
              `${s.openQuestionText ?? 'The model is waiting on a user decision.'} `
              + `The goal was blocked automatically after ${config.stallRounds} consecutive unanswered-question rounds; `
              + 'answer the question and resume the goal to continue.')
            s.stalls = 0
            s.stallNudged = false
          } else if (config.nudge && !s.stallNudged) {
            s.stallNudged = true
            nudge(agent, QUESTION_NUDGE_TEXT)
          }
        } else if (s.toolCallsThisTurn === 0) {
          s.reportTurns += 1
          if (s.reportTurns >= config.reportTurns) {
            blockGoal(agent, goal,
              `The model ended ${config.reportTurns} consecutive goal rounds with a report and no tool work, `
              + 'and no user message arrived. The last report may contain a pending decision; '
              + 'answer it (or confirm the goal is done) and resume the goal to continue.')
            s.reportTurns = 0
            s.reportNudged = false
          } else if (config.nudge && !s.reportNudged) {
            s.reportNudged = true
            nudge(agent, REPORT_NUDGE_TEXT)
          }
        } else {
          s.reportTurns = 0
          s.reportNudged = false
        }
        break
      }
    }
  })
  const stopDisposed = ctx.on('session/disposed', (session) => { state.delete(session.id) })
  return () => {
    stopEvent()
    stopDisposed()
  }
}
