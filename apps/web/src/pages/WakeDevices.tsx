import { useState, type FormEvent } from "react";
import type { z } from "zod";
import { WakeDeviceInput, type HomelabView, type WakeDevice } from "@overwatch/protocol";
import { errorMessage } from "../api.ts";
import { useCreatePlan, useDeleteWakeDevice, useExecutePlan, useSaveWakeDevice } from "../queries.ts";
import { useToast } from "../toast.tsx";
import { Empty, Section } from "../ui.tsx";

const SHOWN = 6;
const NO_RELAY =
  "no online machine with Overwatch is on its network, and a wake packet cannot leave it. Install the daemon on one there.";

/** Turning a device on is harmless, so one click plans and runs it; it is audited like every other action. */
function useWake() {
  const create = useCreatePlan();
  const execute = useExecutePlan();
  const toast = useToast();
  const wake = async (d: WakeDevice) => {
    if (!d.relay) return toast(`${d.name} is saved, but ${NO_RELAY}`, "bad");
    try {
      const plan = await create.mutateAsync({ actionId: "device.wake", input: { deviceId: d.id } });
      const r = await execute.mutateAsync({ planId: plan.id, confirmation: plan.confirm });
      const failed = r.steps.find((s) => s.error)?.error;
      if (r.status === "failed") toast(`${d.name} was not woken: ${failed ?? "the packet was not sent"}`, "bad");
      else if (r.dryRun) toast(`Practice mode (dry-run) is on: no packet was sent to ${d.name}`);
      else if (r.status === "running") toast(`${d.relay} has not picked it up yet; see Tools, Actions, Earlier plans`);
      else toast(`Wake packet sent to ${d.name}. Starting can take a minute.`);
    } catch (e) {
      toast(errorMessage(e), "bad");
    }
  };
  return { wake, busy: create.isPending || execute.isPending };
}

function DeviceRow({ d }: { d: WakeDevice }) {
  const { wake, busy } = useWake();
  const remove = useDeleteWakeDevice();
  const toast = useToast();
  return (
    <li className="row wake-row">
      <span className="row-main">
        <strong>{d.name}</strong>
        <span className="muted small">
          <span className="mono">{d.ip}</span> · <span className="mono">{d.mac}</span>
          {d.relay ? ` · sent by ${d.relay}` : null}
        </span>
        {d.relay ? null : (
          <span className="small field-error">{`${NO_RELAY.charAt(0).toUpperCase()}${NO_RELAY.slice(1)}`}</span>
        )}
      </span>
      <span className="btn-row">
        <button
          type="button"
          className="btn btn-primary"
          disabled={!d.relay || busy}
          onClick={() => void wake(d)}
          aria-label={`Wake ${d.name}`}
        >
          {busy ? "Waking…" : "Wake"}
        </button>
        <button
          type="button"
          className="btn"
          disabled={remove.isPending}
          onClick={() => remove.mutate(d.id, { onError: (e) => toast(errorMessage(e), "bad") })}
          aria-label={`Remove ${d.name}`}
        >
          Remove
        </button>
      </span>
    </li>
  );
}

const FIELDS = [
  ["name", "Name", "gaming-pc"],
  ["mac", "MAC address", "2c:f0:5d:11:22:33"],
  ["ip", "IP address", "10.100.40.50"],
] as const;
const EMPTY = { name: "", mac: "", ip: "" };

function AddForm() {
  const save = useSaveWakeDevice();
  const toast = useToast();
  const [values, setValues] = useState<z.input<typeof WakeDeviceInput>>(EMPTY);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = WakeDeviceInput.safeParse(values);
    if (!parsed.success) {
      const at = Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message]));
      setErrors({
        ...at,
        ...(at["name"] ? { name: "Give it a name" } : {}),
        ...(at["ip"] ? { ip: "Not an IPv4 address" } : {}),
      });
      return;
    }
    setErrors({});
    save.mutate(parsed.data, {
      onSuccess: () => {
        setValues(EMPTY);
        toast(`${parsed.data.name} added`);
      },
      onError: (err) => toast(errorMessage(err), "bad"),
    });
  };
  return (
    <details className="drill">
      <summary>Add another device</summary>
      <form className="form" onSubmit={submit} noValidate>
        {FIELDS.map(([key, label, example]) => (
          <div key={key} className="field">
            <label htmlFor={`wake-${key}`}>{label}</label>
            <input
              id={`wake-${key}`}
              value={values[key]}
              placeholder={example}
              onChange={(e) => setValues({ ...values, [key]: e.target.value })}
              aria-invalid={Boolean(errors[key])}
              aria-describedby={errors[key] ? `wake-${key}-err` : undefined}
              autoComplete="off"
              spellCheck={false}
            />
            {errors[key] ? (
              <span id={`wake-${key}-err`} className="field-error" role="alert">
                {errors[key]}
              </span>
            ) : null}
          </div>
        ))}
        <button type="submit" className="btn" disabled={save.isPending}>
          Add device
        </button>
      </form>
    </details>
  );
}

export function WakeSection({ devices, suggestions }: Pick<HomelabView, "devices" | "suggestions">) {
  const save = useSaveWakeDevice();
  const toast = useToast();
  const { wake, busy } = useWake();
  const [all, setAll] = useState(false);
  const shown = all ? suggestions : suggestions.slice(0, SHOWN);
  return (
    <>
      <p className="muted">
        Turns a sleeping device on over the network. Wake-on-LAN must be on in its BIOS and network settings.
      </p>
      {devices.length === 0 ? null : (
        <Section title="Your devices">
          <ul className="rows">
            {devices.map((d) => (
              <DeviceRow key={d.id} d={d} />
            ))}
          </ul>
        </Section>
      )}
      <Section title="Seen on your network" aside={<span className="muted small">Waking one saves it above</span>}>
        {suggestions.length === 0 ? (
          <Empty title="No other devices found">
            Devices come from the firewall's DHCP leases and ARP table, on networks where a machine with Overwatch is
            online.
          </Empty>
        ) : (
          <ul className="rows">
            {shown.map((s) => (
              <li key={s.mac} className="row wake-row">
                <span className="row-main">
                  <strong>{s.name}</strong>
                  <span className="muted small">
                    <span className="mono">{s.ip}</span> · <span className="mono">{s.mac}</span>
                    {s.vendor && s.vendor !== s.name ? ` · ${s.vendor}` : null}
                  </span>
                </span>
                <button
                  type="button"
                  className="btn"
                  disabled={save.isPending || busy}
                  onClick={() =>
                    save.mutate(
                      { name: s.name.slice(0, 60), mac: s.mac, ip: s.ip },
                      {
                        // It moves to "Your devices", so next time it is at the top.
                        onSuccess: (view) => {
                          const saved = view.devices.find((d) => d.mac === s.mac);
                          if (saved) void wake(saved);
                        },
                        onError: (e) => toast(errorMessage(e), "bad"),
                      },
                    )
                  }
                  aria-label={`Wake ${s.name}`}
                >
                  Wake
                </button>
              </li>
            ))}
          </ul>
        )}
        {suggestions.length > SHOWN ? (
          <button type="button" className="linkish attn-more" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? "Show fewer" : `Show ${suggestions.length - SHOWN} more`}
          </button>
        ) : null}
        <AddForm />
      </Section>
    </>
  );
}
