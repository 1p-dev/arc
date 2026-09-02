// Campaign helper: populate a contact list with N test contacts (email channels)
// from .env.test aliases, so a flow that addresses it passes the grounded gate.
//   node evals/drivers/_camp-populate.mjs <listId> <alias1> <alias2> ...
import { openContext, closeContext, alias, log } from "./concierge-helpers.mjs";

const listId = process.argv[2];
const names = process.argv.slice(3);
if (!listId || names.length === 0) { console.error("usage: node evals/drivers/_camp-populate.mjs <listId> <alias...>"); process.exit(2); }

const ctx = await openContext();
try {
  const now = new Date().toISOString();
  // Ensure the list exists.
  await ctx.ssh.queryDb(
    `INSERT OR IGNORE INTO contact_lists (id,name,description,createdAt,updatedAt) VALUES ('${listId}','${listId}','campaign test list','${now}','${now}')`,
  );
  for (const name of names) {
    const email = alias(name); // from .env.test, never printed
    const cid = `c_${listId}_${name}`.replace(/[^a-z0-9_]/gi, "");
    const chid = `ch_${cid}`;
    await ctx.ssh.queryDb(`DELETE FROM contact_channels WHERE contactId='${cid}'`).catch(() => {});
    await ctx.ssh.queryDb(`DELETE FROM contacts WHERE id='${cid}'`).catch(() => {});
    await ctx.ssh.queryDb(
      `INSERT INTO contacts (id,listId,workspaceId,displayName,kind,isPrimary,metadata,tags,createdAt,updatedAt) ` +
      `VALUES ('${cid}','${listId}','default','${name[0].toUpperCase()}${name.slice(1)} (test)','customer',0,NULL,'[]','${now}','${now}')`,
    );
    await ctx.ssh.queryDb(
      `INSERT INTO contact_channels (id,contactId,listId,channel,account,address,urgencies,priority,verified,notifyVia,createdAt,updatedAt) ` +
      `VALUES ('${chid}','${cid}','${listId}','email',NULL,'${email}','[]',0,1,NULL,'${now}','${now}')`,
    );
    log(`added ${name} to ${listId}`, "(email channel)");
  }
  const check = await ctx.ssh.queryDb(
    `SELECT (SELECT count(*) FROM contacts WHERE listId='${listId}') members, ` +
    `(SELECT count(DISTINCT c.id) FROM contacts c JOIN contact_channels ch ON ch.contactId=c.id WHERE c.listId='${listId}') reachable`,
  );
  log(`${listId}:`, JSON.stringify(check[0]));
} finally { await closeContext(ctx); }
