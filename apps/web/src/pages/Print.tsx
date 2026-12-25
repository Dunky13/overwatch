import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { PRINT_MAX_BYTES, type PrintOption, type PrintStatus } from "@overwatch/protocol";
import { api, ApiFailure, errorMessage } from "../api.ts";
import { bytes, sentence } from "../format.ts";
import { keys, usePrint, usePrintOptions } from "../queries.ts";
import {
  applyPreset,
  choiceLabel,
  copiesValid,
  DEFAULTS,
  HIDDEN_KEYS,
  loadSettings,
  MAIN_KEYS,
  pageMm,
  PRESETS,
  rangeValid,
  sanitize,
  saveSettings,
  Settings,
  sizeLabel,
  toQuery,
} from "../printSettings.ts";
import { useToast } from "../toast.tsx";
import { Badge, Empty, ErrorState, Loading, PageHeader, Pick, Section, Time } from "../ui.tsx";
import { usePrinterData } from "../integrations.ts";
import { issuesOf, PrinterPanel, statusLabel } from "./PrinterPanel.tsx";
import { Printer3dPanel } from "./Printer3dPanel.tsx";

type Option = z.infer<typeof PrintOption>;
type Configured = Extract<z.infer<typeof PrintStatus>, { configured: true }>;

const TYPES = ["application/pdf", "image/jpeg", "image/png", "text/plain"];
const BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  txt: "text/plain",
};
const TOO_BIG = "File is larger than 16 MB";
const HEIC =
  "HEIC photos can't be printed directly: pick the photo from Photos (it's converted to JPEG) or export it as JPEG.";
const BAD_TYPE = "Unsupported file type: choose a PDF, JPEG, PNG or text file";

// The browser's type, or (when empty or not printable) one inferred from the extension; null = unsupported.
export function printType(file: File): string | null {
  if (TYPES.includes(file.type)) return file.type;
  return BY_EXT[file.name.split(".").pop()?.toLowerCase() ?? ""] ?? null;
}
const isHeic = (file: File): boolean => /\.(heic|heif)$/i.test(file.name) || /^image\/hei[cf]$/.test(file.type);
const fileProblem = (file: File): string | null =>
  file.size > PRINT_MAX_BYTES ? TOO_BIG : printType(file) !== null ? null : isHeic(file) ? HEIC : BAD_TYPE;

// One status line. The probe says whether the printer is reachable now; the integration adds what it is doing,
// or when it was last seen. The compact alert is the worst one.
function StatusLine({ s }: { s: Configured | null }) {
  const { status, data } = usePrinterData();
  const integrationOff = status?.status === "error";
  const off = s?.printerOn === false || (s?.printerOn == null && integrationOff);
  const unknown = s?.printerOn == null && status?.status !== "error" && status?.status !== "ok";
  const worst = off ? null : issuesOf(data)[0];
  return (
    <div className="print-status">
      {unknown ? (
        <Badge tone="muted">Printer status unknown</Badge>
      ) : off ? (
        <Badge tone="warn">Off or unreachable: jobs wait and print once it&apos;s on</Badge>
      ) : (
        <Badge tone="ok">
          {data && !integrationOff ? `Printer on · ${statusLabel(data, false).text}` : "Printer on"}
        </Badge>
      )}
      {off && data ? (
        <span className="muted small">
          {" · "}last seen <Time iso={data.lastSeen} />
        </span>
      ) : null}
      {worst ? (
        <p className="print-alerts">
          <Badge tone={worst.tone}>{worst.text}</Badge>
        </p>
      ) : null}
    </div>
  );
}

// Approximate on-screen page: the driver and CUPS lay out the real one.
function Preview({
  file,
  type,
  s,
  defaultSize,
  note,
}: {
  file: File;
  type: string;
  s: Settings;
  defaultSize: string;
  note: string[];
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [wide, setWide] = useState(false);
  const isText = type === "text/plain";
  useEffect(() => {
    setWide(false);
    if (isText) {
      void file.slice(0, 4000).text().then(setText);
      return;
    }
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => {
      URL.revokeObjectURL(u);
      setUrl(null);
    };
  }, [file, isText]);
  const { w, h } = pageMm({ ...s, size: s.size || defaultSize });
  const landscape = s.orientation === "auto" ? type.startsWith("image/") && wide : s.orientation === "landscape";
  const mono = s.color === "monochrome";
  return (
    <figure className="stack">
      <div
        className="print-page"
        role="group"
        aria-label="Print preview"
        style={{
          aspectRatio: landscape ? `${h} / ${w}` : `${w} / ${h}`,
          // Borderless prints to the paper edge; otherwise leave a margin.
          padding: s.borderless ? 0 : "5%",
          ...(mono ? { filter: "grayscale(1)" } : {}),
        }}
      >
        {isText ? (
          <pre>{text}</pre>
        ) : url && type === "application/pdf" ? (
          <object type="application/pdf" data={url} aria-label={file.name}>
            <a href={url} target="_blank" rel="noreferrer">
              Open PDF
            </a>
          </object>
        ) : url ? (
          <img
            src={url}
            alt={file.name}
            onLoad={(e) => setWide(e.currentTarget.naturalWidth > e.currentTarget.naturalHeight)}
            style={{ objectFit: s.scaling === "fill" ? "cover" : "contain" }}
          />
        ) : null}
      </div>
      <figcaption className="muted small">
        {sizeLabel(s.size || defaultSize)}
        {s.borderless ? ", borderless" : ""}. Preview is approximate; the printer&apos;s driver lays out the final page.{" "}
        {note.join(" ")}
      </figcaption>
    </figure>
  );
}

// A PPD option as a select: "Printer default" (nothing sent) plus the choices the printer offers.
function PpdPick({
  opt,
  label,
  value,
  onChange,
  skip,
}: {
  opt: Option;
  label?: string;
  value: string;
  onChange: (v: string) => void;
  skip?: (choice: string) => boolean;
}) {
  return (
    <Pick label={label ?? opt.label} value={value} onChange={onChange}>
      <option value="">Printer default{opt.default ? ` (${choiceLabel(opt.key, opt.default)})` : ""}</option>
      {opt.choices
        .filter((c) => !skip?.(c))
        .map((c) => (
          <option key={c} value={c}>
            {choiceLabel(opt.key, c)}
          </option>
        ))}
    </Pick>
  );
}

function PrintForm({ onDone, options }: { onDone: () => void; options: Option[] }) {
  const toast = useToast();
  const form = useRef<HTMLFormElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [raw, setRaw] = useState<Settings>(loadSettings);
  const s = sanitize(raw, options);
  const set = (patch: Partial<Settings>) => {
    const next = { ...raw, ...patch };
    setRaw(next);
    saveSettings(next);
  };
  const [busy, setBusy] = useState(false);
  const problem = file ? fileProblem(file) : null;
  const type = file ? printType(file) : null;
  const isImage = Boolean(type?.startsWith("image/"));
  const copiesOk = copiesValid(s.copies);
  const rangeOk = isImage || rangeValid(s.pageRanges);
  const ok = Boolean(file) && !problem && copiesOk && rangeOk;
  const opt = (key: string) => options.find((o) => o.key === key);
  const size = opt("PageSize");
  const hasBorderless = Boolean(s.size && size?.choices.includes(`${s.size}.Borderless`));
  const advanced = options.filter((o) => !MAIN_KEYS.some((k) => k === o.key) && !HIDDEN_KEYS.includes(o.key));
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!file || !ok || !type) return;
    setBusy(true);
    try {
      await api(`/api/print?${toQuery(s, isImage)}`, z.object({ jobId: z.number() }), {
        method: "POST",
        raw: file,
        headers: { "content-type": type, "x-print-title": encodeURIComponent(file.name) },
      });
      toast(`Sent ${file.name} to the printer queue`);
      form.current?.reset();
      setFile(null);
    } catch (err) {
      toast(err instanceof ApiFailure && err.status === 413 ? TOO_BIG : errorMessage(err), "bad");
    } finally {
      setBusy(false);
      onDone();
    }
  };
  const n = Number(s.copies);
  const note = [
    ...(s.sides !== "one-sided" ? ["Two-sided: pages print on both sides of each sheet."] : []),
    ...(n > 1 ? [`${n} copies print one after another.`] : []),
    ...(s.numberUp !== "1" && !isImage ? [`${s.numberUp} pages per sheet.`] : []),
  ];
  return (
    <form ref={form} className="form print-form" onSubmit={(e) => void send(e)}>
      <label className="field">
        <span>File (PDF, JPEG, PNG or text)</span>
        <input
          type="file"
          accept="application/pdf,image/jpeg,image/png,text/plain"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          aria-invalid={Boolean(problem)}
        />
        {problem ? (
          <span className="field-error" role="alert">
            {problem}
          </span>
        ) : null}
      </label>
      <div className="btn-row" role="group" aria-label="Presets">
        {PRESETS.map((p) => (
          <button
            key={p.name}
            type="button"
            className="btn"
            onClick={() => {
              const next = applyPreset(s, p, options);
              setRaw(next);
              saveSettings(next);
            }}
          >
            {p.name}
          </button>
        ))}
        <button
          type="button"
          className="btn btn-quiet"
          onClick={() => {
            setRaw(DEFAULTS);
            saveSettings(null);
          }}
        >
          Reset to defaults
        </button>
      </div>
      <div className="print-cols">
        <div className="print-col">
          <fieldset>
            <legend>Basics</legend>
            <label className="field">
              <span>Copies</span>
              <input
                type="number"
                min={1}
                max={99}
                value={s.copies}
                onChange={(e) => set({ copies: e.target.value })}
                aria-invalid={!copiesOk}
              />
              {!copiesOk ? (
                <span className="field-error" role="alert">
                  Copies must be a whole number from 1 to 99
                </span>
              ) : null}
            </label>
            <Pick
              label="Color"
              value={s.color}
              onChange={(v) => set({ color: Settings.shape.color.catch("auto").parse(v) })}
            >
              <option value="auto">Auto</option>
              <option value="color">Color</option>
              <option value="monochrome">Black &amp; white</option>
            </Pick>
            <Pick
              label="Two-sided"
              value={s.sides}
              onChange={(v) => set({ sides: Settings.shape.sides.catch("one-sided").parse(v) })}
            >
              <option value="one-sided">Off</option>
              <option value="two-sided-long-edge">Long edge</option>
              <option value="two-sided-short-edge">Short edge</option>
            </Pick>
            <Pick
              label="Orientation"
              value={s.orientation}
              onChange={(v) => set({ orientation: Settings.shape.orientation.catch("auto").parse(v) })}
            >
              <option value="auto">Auto</option>
              <option value="portrait">Portrait</option>
              <option value="landscape">Landscape</option>
            </Pick>
          </fieldset>
          {size || opt("InputSlot") || opt("MediaType") ? (
            <fieldset>
              <legend>Paper</legend>
              {size ? (
                <PpdPick
                  opt={size}
                  label="Size"
                  value={s.size}
                  onChange={(v) => set({ size: v, borderless: false })}
                  skip={(c) => c.endsWith(".Borderless")}
                />
              ) : null}
              {hasBorderless ? (
                <label className="check">
                  <input
                    type="checkbox"
                    checked={s.borderless}
                    onChange={(e) => set({ borderless: e.target.checked })}
                  />
                  Borderless
                </label>
              ) : null}
              {opt("InputSlot") ? (
                <PpdPick opt={opt("InputSlot")!} label="Tray" value={s.slot} onChange={(v) => set({ slot: v })} />
              ) : null}
              {opt("MediaType") ? (
                <PpdPick
                  opt={opt("MediaType")!}
                  label="Paper type"
                  value={s.media}
                  onChange={(v) => set({ media: v })}
                />
              ) : null}
            </fieldset>
          ) : null}
        </div>
        <div className="print-col">
          <fieldset>
            <legend>Quality &amp; layout</legend>
            {opt("cupsPrintQuality") ? (
              <PpdPick
                opt={opt("cupsPrintQuality")!}
                label="Quality"
                value={s.quality}
                onChange={(v) => set({ quality: v })}
              />
            ) : null}
            <Pick
              label="Scaling"
              value={s.scaling}
              onChange={(v) => set({ scaling: Settings.shape.scaling.catch("auto").parse(v) })}
            >
              <option value="auto">Auto</option>
              <option value="auto-fit">Fit if too large</option>
              <option value="fit">Fit to page</option>
              <option value="fill">Fill page</option>
              <option value="none">Actual size</option>
            </Pick>
            <Pick
              label="Pages per sheet"
              disabled={isImage}
              value={s.numberUp}
              onChange={(v) => set({ numberUp: Settings.shape.numberUp.catch("1").parse(v) })}
            >
              {["1", "2", "4", "6", "9", "16"].map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </Pick>
            <label className="field">
              <span>Page range</span>
              <input
                type="text"
                inputMode="numeric"
                placeholder="All pages, or 1-3,5"
                value={s.pageRanges}
                disabled={isImage}
                onChange={(e) => set({ pageRanges: e.target.value.trim() })}
                aria-invalid={!rangeOk}
              />
              {!rangeOk ? (
                <span className="field-error" role="alert">
                  Use page numbers like 1-3,5
                </span>
              ) : null}
            </label>
            <Pick
              label="Odd/even pages"
              disabled={isImage}
              value={s.pageSet}
              onChange={(v) => set({ pageSet: Settings.shape.pageSet.catch("all").parse(v) })}
            >
              <option value="all">All pages</option>
              <option value="odd">Odd pages</option>
              <option value="even">Even pages</option>
            </Pick>
            <label className="check">
              <input type="checkbox" checked={s.reverse} onChange={(e) => set({ reverse: e.target.checked })} />
              Reverse order
            </label>
            {isImage ? <p className="muted small">Page options apply to PDFs and text</p> : null}
          </fieldset>
          {advanced.length > 0 ? (
            <details>
              <summary>Advanced</summary>
              {advanced.map((o) => (
                <PpdPick
                  key={o.key}
                  opt={o}
                  value={s.advanced[o.key] ?? ""}
                  onChange={(v) => {
                    const { [o.key]: _drop, ...rest } = s.advanced;
                    set({ advanced: v ? { ...rest, [o.key]: v } : rest });
                  }}
                />
              ))}
            </details>
          ) : null}
        </div>
      </div>
      {file && type && !problem ? (
        <Preview file={file} type={type} s={s} defaultSize={size?.default ?? "A4"} note={note} />
      ) : null}
      <div className="print-send">
        <button type="submit" className="btn btn-primary" disabled={!ok || busy}>
          {busy ? "Sending…" : "Print"}
        </button>
      </div>
    </form>
  );
}

function Jobs({ jobs, onDone }: { jobs: Configured["jobs"]; onDone: () => void }) {
  const toast = useToast();
  const [busyId, setBusyId] = useState<number | null>(null);
  const cancel = async (id: number) => {
    setBusyId(id);
    try {
      await api(`/api/print/jobs/${id}`, z.null(), { method: "DELETE" });
      toast("Print job cancelled");
    } catch (err) {
      toast(errorMessage(err), "bad");
    } finally {
      setBusyId(null);
      onDone();
    }
  };
  if (jobs.length === 0) return <Empty title="Nothing waiting to print" />;
  return (
    <ul className="rows">
      {jobs.map((j) => (
        <li key={j.id} className="row print-row">
          <span className="row-main">
            <strong>{j.title}</strong>
            <span className="muted small">
              {bytes(j.sizeBytes)}, {j.rank === "active" ? "printing or waiting for the printer" : `${j.rank} in line`}
            </span>
            {j.failed && (
              <span className="print-failed small">
                Can&apos;t print this file{j.status ? `: ${j.status}` : ""}. Cancel it.
              </span>
            )}
          </span>
          <button
            type="button"
            className="btn"
            aria-label={`Cancel ${j.title}`}
            disabled={busyId === j.id}
            onClick={() => void cancel(j.id)}
          >
            Cancel
          </button>
        </li>
      ))}
    </ul>
  );
}

export function PrintPage() {
  const q = usePrint();
  const qc = useQueryClient();
  const refetch = () => void qc.invalidateQueries({ queryKey: keys.print });
  const s = q.data;
  const configured = s?.configured === true;
  // Options are only requested once the queue exists; without them the form still offers the generic settings.
  const options = usePrintOptions(configured || q.isError);
  return (
    <>
      <PageHeader title="Print" />
      {q.isPending ? (
        <Loading label="Loading printer" />
      ) : s && !s.configured ? (
        <Empty title="Printing is not set up">
          {sentence(s.reason)} Run deploy/install-print.sh, then set PRINT_QUEUE in the hub environment to the CUPS
          queue it creates.
        </Empty>
      ) : (
        <>
          {/* A failed status read must not block printing. */}
          {q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : null}
          <StatusLine s={s?.configured ? s : null} />
          <Section title="Print a file">
            <PrintForm onDone={refetch} options={options.data?.options ?? []} />
          </Section>
          {s?.configured ? (
            <Section title="Queue">
              <p className="muted small">
                Queue {s.queue}: {s.state === "printing" && s.printerOn === false ? "waiting for the printer" : s.state}
                {s.state === "stopped" && s.reasons.length > 0 ? ` (${s.reasons.join(", ")})` : ""}
              </p>
              <Jobs jobs={s.jobs} onDone={refetch} />
            </Section>
          ) : null}
          <PrinterPanel />
        </>
      )}
      <Printer3dPanel />
    </>
  );
}
