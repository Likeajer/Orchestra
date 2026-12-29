// Shared final authority check and Host receipt correlation for both scheduling backends.
import { fresh, reference } from './control-store.mjs';
import { reject, errorCode } from './control-contract.mjs';

export async function driveTurn({
  row,
  workspace,
  store,
  host,
  authorize,
  workshop,
  ownsAttempt,
  sink,
  fail,
  settleCancellation,
  accept,
}) {
  const op = row.op;
  let native,
    turn,
    request,
    development,
    connected = false,
    started = false;

  try {
    const project = authorize(row);
    if (project.cwd !== workspace || !ownsAttempt()) reject('STALE_TARGET');
    const args = JSON.parse(row.body);
    const session = row.thread ? store.session(row.thread) : null;
    if (
      row.thread &&
      (!session?.last_turn || session.blocked || session.scope !== row.scope || session.principal !== row.principal)
    )
      reject('THREAD_BLOCKED');
    request = {
      operationId: op,
      cwd: project.cwd,
      beforeSubmit: () => authorize(row),
      progress: (tool, status) =>
        store.run(
          'INSERT INTO tool_events(op,at,tool,status) VALUES(?,?,?,?)',
          op,
          new Date().toISOString(),
          tool,
          status
        ),
      ...(session
        ? {
            threadId: session.native,
            lastTurnId: session.last_turn,
            lastStatus: store.lastStatus(session),
            restore: true,
          }
        : {}),
      text:
        args.message ??
        [args.objective, '', 'Acceptance criteria', ...args.acceptance_criteria.map((s) => '- ' + s)].join('\n'),
    };
    if (project.development) {
      development = workshop.turn(project, row, request.beforeSubmit);
      request.development = development.tools;
      request.text = development.instruction + '\n' + request.text;
    }
  } catch (e) {
    const code = errorCode(e);
    return fail(false, code === 'INTERNAL' ? 'DOWNSTREAM_REJECTED' : code);
  }
  store.change(op, 'queued', 'sending');
  native = request.threadId;
  try {
    const final = await host.run(request, async (event) => {
      if (event.operationId !== op || (native && event.threadId !== native)) throw Error('Unexpected Codex response');
      if (['failed', 'unknown', 'interrupted'].includes(event.state)) return;
      if (!native) {
        if (event.state !== 'bound' || !event.threadId) throw Error('Missing Codex binding');
        native = event.threadId;
        const thread =
          row.principal === null
            ? reference(row.scope, 'codex', native)
            : reference(row.scope, 'codex', row.principal, native);
        store.atomic(() => {
          store.run(
            'INSERT INTO sessions(ref,native,project,scope,revision,principal) VALUES(?,?,?,?,?,?)',
            thread,
            native,
            row.project,
            row.scope,
            fresh(),
            row.principal
          );
          row = store.update(op, 'queued', 'sending', null, { thread });
        });
      }
      if (!connected) {
        await sink({ type: 'connected', sessionId: native, resumed: Boolean(request.threadId) });
        connected = true;
      }
      if (event.state === 'bound') return;
      if (!event.turnId || (turn && turn !== event.turnId)) throw Error('Turn mismatch');
      turn = event.turnId;
      if (event.state === 'completed') return;
      if (event.state === 'started') {
        started = true;
        await sink({ type: 'turnStarted', turnIdentity: { sessionId: native } });
      }
      store.change(op, event.state, 'sending', null, { turn });
    });
    if (
      final?.state === 'interrupted' &&
      turn &&
      final.threadId === native &&
      turn === final.turnId &&
      final.operationId === op
    ) {
      await settleCancellation(turn);
      store.atomic(() => {
        store.run(
          'UPDATE sessions SET last_turn=?,revision=? WHERE ref=? AND principal IS ?',
          turn,
          fresh(),
          row.thread,
          row.principal
        );
        store.update(op, 'interrupted', 'done', null, { turn });
      });
      return;
    }
    if (final?.state === 'failed')
      return fail(final.operationId !== op || Boolean(turn && turn !== final.turnId), undefined, turn);
    if (
      final?.state !== 'completed' ||
      !started ||
      final.threadId !== native ||
      !turn ||
      final.turnId !== turn ||
      final.operationId !== op
    )
      return fail(true, undefined, turn);
    await sink({ type: 'turnSettled', stopReason: 'completed', turnIdentity: { sessionId: native } });
    const report = development ? await development.finish(final.resultText) : null;
    await accept(turn);
    store.atomic(() => {
      if (report)
        store.run(
          'UPDATE operations SET binding=?,excerpt=? WHERE op=?',
          JSON.stringify({ ...JSON.parse(row.binding), report: report.evidence }),
          report.excerpt,
          op
        );
      store.run('UPDATE sessions SET last_turn=? WHERE ref=? AND principal IS ?', turn, row.thread, row.principal);
      store.update(op, 'completed', 'done', null, { turn, result: final.resultText });
    });
  } catch {
    return fail(true);
  }
}
