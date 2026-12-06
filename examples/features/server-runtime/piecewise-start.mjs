// Start only the pieces a test or a tool needs. A source runs an action with no hub, and a hub
// answers a connection with no link, no store and no socket: the caller hands it each message
// and takes what it answers.
import { Hub, Source } from '../../../gad/hub.mjs';

const make_source = () => new Source({ owner: 'demo', ver_base: 'A', ver_g: 1, authorize: { note: () => true },
  docs: [{ kind: 'note', key: 'n', data: { text: 'hello' } }] });

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="source">A source alone</button><output id="source-out"></output></div>
    <div class="row"><button id="hub">A hub and a source, no link</button><output id="hub-out"></output></div>`;

  // One piece: the source. `run` is what a hub calls for an action; a test may call it itself.
  stage.querySelector('#source').onclick = async () => {
    const source = make_source();
    const { versions } = await source.run('set', 'note', 'n', { text: 'changed' }, { actor: 'user:ann' });
    stage.querySelector('#source-out').textContent = `"${source.view('note', 'n').data.text}" at ${versions[0].ver_base}:${versions[0].ver_g}`;
  };

  // Two pieces. Without `auto` the hub serves what it received when flush() is called, and a
  // connection given no `send` keeps the hub's messages until take().
  stage.querySelector('#hub').onclick = async () => {
    const hub = new Hub({ ver_base: 'H1', sources: [make_source()] });
    const conn = hub.connect({ actor: 'user:ann' });
    conn.receive({ type: 'sub', id: 1, kind: 'note', key: 'n' });
    await hub.flush();
    stage.querySelector('#hub-out').textContent = conn.take().map((msg) => msg.type).join(', ');
  };
  return () => {};
}

export async function check(stage, { click, text, until }) {
  click('#source');
  await until(() => text('#source-out'), 'the action run');
  click('#hub');
  await until(() => text('#hub-out'), 'the hub flushed');
  const saw = { source: text('#source-out'), hub: text('#hub-out') };
  return { ok: saw.source === '"changed" at A:2' && saw.hub === 'welcome, tx, ready', ...saw };
}
