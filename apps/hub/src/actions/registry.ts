import { launchCommunityScript } from "./communityScripts.ts";
import { clusterUpgrade } from "./cluster.ts";
import { k8sSpinUp } from "./k8s.ts";
import { proxmoxPower } from "./proxmoxPower.ts";
import { queueReorder } from "./queue.ts";
import { skillSetState } from "./skills.ts";
import { tailscaleDevice } from "./tailscale.ts";
import type { Action } from "./types.ts";

export const ACTIONS: Action[] = [
  launchCommunityScript,
  tailscaleDevice,
  k8sSpinUp,
  clusterUpgrade,
  proxmoxPower,
  skillSetState,
  queueReorder,
];
