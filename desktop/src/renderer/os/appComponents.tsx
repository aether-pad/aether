/** appComponents.tsx — AppId → the app's component. */
import type { AppId } from "../../../../shared/contract.ts";
import type { ComponentType } from "react";
import { Empty } from "../ui/kit.tsx";
import Trenches from "../apps/Trenches.tsx";
import Positions from "../apps/Positions.tsx";
import Brain from "../apps/Brain.tsx";
import Memory from "../apps/Memory.tsx";
import Chat from "../apps/Chat.tsx";
import XApp from "../apps/XApp.tsx";
import Kolscan from "../apps/Kolscan.tsx";
import Wallets from "../apps/Wallets.tsx";
import SimLab from "../apps/SimLab.tsx";
import Skills from "../apps/Skills.tsx";
import Keys from "../apps/Keys.tsx";
import Settings from "../apps/Settings.tsx";
import Recorder from "../apps/Recorder.tsx";
import Voice from "../apps/Voice.tsx";
import Telegram from "../apps/Telegram.tsx";
import Security from "../apps/Security.tsx";
import Files from "../apps/Files.tsx";
import Launch from "../apps/Launch.tsx";
import Vault from "../apps/Vault.tsx";
import Remote from "../apps/Remote.tsx";
import { installE2Wires } from "../lib/e2wire.ts";

const C: Partial<Record<AppId, ComponentType>> = { trenches: Trenches, positions: Positions, brain: Brain, memory: Memory, chat: Chat, x: XApp, kolscan: Kolscan, wallets: Wallets, simlab: SimLab, skills: Skills, keys: Keys, settings: Settings, recorder: Recorder, voice: Voice, telegram: Telegram, security: Security, files: Files, launch: Launch, vault: Vault, remote: Remote };

installE2Wires();

export function AppBody({ id }: { id: AppId }) {
  const Comp = C[id];
  return Comp ? <Comp /> : <Empty title="No such app" />;
}
