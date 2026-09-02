// Campaign helper: add ONE contact with a chosen id + an email channel (from a
// .env.test alias) to a list, so a flow's contact:<id> reference resolves.
//   node evals/drivers/_camp-add-contact.mjs <listId> <contactId> <alias> "<Display Name>" [kind]
import { openContext, closeContext, alias, log } from "./concierge-helpers.mjs";

const [listId, contactId, aliasName, displayName, kind = "team"] = process.argv.slice(2);
if (!listId || !contactId || !aliasName || !displayName) {
  console.error('usage: node evals/drivers/_camp-add-contact.mjs <listId> <contactId> <alias> "<Display Name>" [kind]');
  process.exit(2);
}
const ctx = await openContext();
try {
  const now = new Date().toISOString();
  const email = alias(aliasName); // from .env.test, never printed
  await ctx.ssh.queryDb(`INSERT OR IGNORE INTO contact_lists (id,name,description,createdAt,updatedAt) VALUES ('${listId}','${listId}','campaign','${now}','${now}')`);
  await ctx.ssh.queryDb(`DELETE FROM contact_channels WHERE contactId='${contactId}'`).catch(() => {});
  await ctx.ssh.queryDb(`DELETE FROM contacts WHERE id='${contactId}'`).catch(() => {});
  await ctx.ssh.queryDb(
    `INSERT INTO contacts (id,listId,workspaceId,displayName,kind,isPrimary,metadata,tags,createdAt,updatedAt) ` +
    `VALUES ('${contactId}','${listId}','default','${displayName}','${kind}',0,NULL,'[]','${now}','${now}')`,
  );
  await ctx.ssh.queryDb(
    `INSERT INTO contact_channels (id,contactId,listId,channel,account,address,urgencies,priority,verified,notifyVia,createdAt,updatedAt) ` +
    `VALUES ('ch_${contactId}','${contactId}','${listId}','email',NULL,'${email}','[]',0,1,NULL,'${now}','${now}')`,
  );
  log(`added contact '${contactId}' (${displayName}) to ${listId} with an email channel`);
} finally { await closeContext(ctx); }
