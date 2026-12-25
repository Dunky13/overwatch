import { align } from "./align.ts";
import { backupJob } from "./backupJob.ts";
import { backupNow } from "./backupNow.ts";
import { launchCommunityScript } from "./communityScripts.ts";
import { clusterUpgrade } from "./cluster.ts";
import { guestUpdate } from "./guestUpdate.ts";
import { piUpdate } from "./piUpdate.ts";
import { k8sSpinUp } from "./k8s.ts";
import { proxmoxPower } from "./proxmoxPower.ts";
import { queueReorder } from "./queue.ts";
import { skillSetState } from "./skills.ts";
import { tailscaleDevice } from "./tailscale.ts";
import { wakeDevice } from "./wake.ts";
import type { Action } from "./types.ts";

export const ACTIONS: Action[] = [
  launchCommunityScript,
  guestUpdate,
  piUpdate,
  tailscaleDevice,
  k8sSpinUp,
  clusterUpgrade,
  proxmoxPower,
  backupJob,
  backupNow,
  align,
  skillSetState,
  queueReorder,
  wakeDevice,
];
