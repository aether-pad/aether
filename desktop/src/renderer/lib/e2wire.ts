/**
 * e2wire.ts — app-wide reactions for the launch, vault and phone-link apps that
 * must work while their windows are closed. Installed once from appComponents.
 *   remote.otp.needed  a phone asked for something that needs an authenticator and none is set up:
 *                      open the Remote app on its authenticator tab, saying which action asked.
 */
import { on } from "./bridge.ts";
import { open } from "../os/wm.ts";

let done = false;
export function installE2Wires() {
  if (done) return;
  done = true;
  on("remote.otp.needed", (d) => {
    open("remote", { tab: "otp", askDevice: String(d?.device ?? ""), askMethod: String(d?.method ?? ""), askAt: Date.now() });
  });
}
