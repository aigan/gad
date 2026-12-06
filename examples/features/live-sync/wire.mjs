// A tab's wire, for the demos of this directory: every message the tab's link sends (→) and
// receives (←) is handed to `seen` on its way. Nothing is changed or held back.
//
//   const ann = tap(world.tab('ann', { start: false }), (dir, msg) => log(line(dir, msg)));

/** Taps `tab`'s transport, then starts its link. The tab must not have been started. */
export function tap(tab, seen) {
  const open = tab.link.transport;
  tab.link.transport = (io) => {
    const conn = open({ ...io, on_message: (msg) => { seen('←', msg); io.on_message(msg); } });
    return { ...conn, send: (msg) => { seen('→', msg); conn.send(msg); } };
  };
  tab.link.start();
  return tab;
}

/** One message as one short line: its type, the doc it names, and what matters of the rest. */
export function line(dir, msg) {
  const doc = msg.kind ? ` ${msg.kind}/${msg.key}` : '';
  let more = '';
  if (msg.type === 'tx') more = ` ${msg.owner} ${msg.ver_g}: ${msg.changes.map((c) => `${c.kind}/${c.key}${c.pushed ? ' pushed' : ''}`).join(', ')}`;
  else if (msg.type === 'method') more = ` ${msg.name} (req ${msg.req})`;
  else if (msg.error) more = ` error ${msg.error.class}: ${msg.error.why}`;
  else if (msg.unchanged) more = ' unchanged';
  else if (msg.type === 'sub' && msg.version) more = ` at version ${msg.version.ver_base} ${msg.version.ver_g}`;
  return `${dir} ${msg.type}${doc}${more}`;
}
