/**
 * rename.js — the app is Aether now; earlier it was Attention, V, Trencher/Trench and MiLO.
 * Once, rename the saved names that still carry an earlier one. A name the owner picked
 * themselves stays, and so does a name chosen again after the rename.
 */
const OLD = /^(attention|v|trencher|trench|milo)$/i;
const OLD_REMOTE = /^(attention|v|trencher|trench|milo)( on the mac)?$/i;

export function renameToAether(config) {
  const app = config.get("app") || {};
  if (app.aetherRenamed) return false;
  if (OLD.test(String(app.name || ""))) config.set("app", { name: "Aether" });
  const remote = config.get("remote");
  if (remote && OLD_REMOTE.test(String(remote.name || ""))) config.set("remote", { name: String(remote.name).replace(/^(attention|v|trencher|trench|milo)/i, "Aether") });
  const voice = config.get("voice");
  if (voice && OLD.test(String(voice.wakeWord || ""))) config.set("voice", { wakeWord: "aether" });
  config.set("app", { aetherRenamed: Date.now() });
  return true;
}
