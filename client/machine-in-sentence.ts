/** How a sentence of the synced screens names a machine. A label that stands alone, as in the machine column, is not one. */
import { useTranslation } from "@getpaseo/plugin/client";
import { messages } from "./messages";
import { shortMachineName, type SyncedMachine } from "./skill-hub-view";

/**
 * A machine inside a sentence is its name. With no name, this machine is "máy này" and another one is
 * "máy <6 characters>", in lower case. `word` keeps "máy" before a name too, for a sentence whose text needs it.
 */
export function useMachineInSentence() {
  const { t } = useTranslation(messages);
  return (machine: SyncedMachine, { word = false } = {}) => {
    if (machine.name === null && machine.own) return t("synced.thisMachineInline");
    if (machine.name !== null && !word) return machine.name;
    return t("synced.machineNameInline", { name: shortMachineName(machine) });
  };
}
