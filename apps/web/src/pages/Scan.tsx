import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import {
  PrintStatus,
  PrintSubmitResult,
  SCAN_REGION_SIZES,
  ScanColorMode,
  ScanFormat,
  ScanIntent,
  ScanRegion,
  ScanResult,
  ScanSettings,
  type ScanFile,
  type ScanInfo,
} from "@overwatch/protocol";
import { api, errorMessage } from "../api.ts";
import { bytes } from "../format.ts";
import { loadSetting, saveSetting } from "../persisted.ts";
import { keys, useScanInfo, useScans } from "../queries.ts";
import { useToast } from "../toast.tsx";
import { Badge, Empty, ErrorState, Loading, PageHeader, Pick, Section, Time } from "../ui.tsx";

type Settings = z.infer<typeof ScanSettings>;
type File_ = z.infer<typeof ScanFile>;
type Caps = NonNullable<Extract<z.infer<typeof ScanInfo>, { configured: true }>["capabilities"]>;
type SourceCaps = NonNullable<Caps["platen"]>;

const STORAGE_KEY = "overwatch.scan.settings";
const DOCUMENT: Settings = {
  source: "Platen",
  colorMode: "Grayscale8",
  resolution: 300,
  format: "application/pdf",
  intent: "Document",
  region: "a4",
};
const PRESETS: { name: string; settings: Settings }[] = [
  { name: "Document PDF", settings: DOCUMENT },
  {
    name: "Photo",
    settings: {
      ...DOCUMENT,
      colorMode: "RGB24",
      resolution: 600,
      format: "image/jpeg",
      intent: "Photo",
      region: "photo10x15",
    },
  },
  { name: "Multi-page", settings: { ...DOCUMENT, source: "Adf", resolution: 200 } },
];
const COLORS: Record<z.infer<typeof ScanColorMode>, string> = {
  RGB24: "Color",
  Grayscale8: "Grayscale",
  BlackAndWhite1: "Black & white",
};
const FORMATS: Record<z.infer<typeof ScanFormat>, string> = { "application/pdf": "PDF", "image/jpeg": "JPEG" };
const INTENTS: Record<z.infer<typeof ScanIntent>, string> = {
  Document: "Document",
  Photo: "Photo",
  TextAndGraphic: "Text & graphics",
};
const REGIONS: Record<z.infer<typeof ScanRegion>, string> = {
  a4: "A4",
  letter: "Letter",
  a5: "A5",
  photo10x15: "10×15 photo",
  full: "Full glass",
};
// Only sizes the source can scan are offered: not larger than its maximum, not smaller than its minimum page.
function regionFits(r: z.infer<typeof ScanRegion>, c: SourceCaps | null): boolean {
  if (!c || r === "full") return true;
  const [w, h] = SCAN_REGION_SIZES[r];
  return w <= c.maxWidth && h <= c.maxHeight && w >= c.minPageWidth && h >= c.minPageHeight;
}
const FALLBACK_RESOLUTIONS = [75, 100, 150, 200, 300, 400, 600];

// Keeps a remembered or preset value only if the chosen source supports it.
const pick = <T,>(wanted: T, allowed: readonly T[]): T => (allowed.includes(wanted) ? wanted : (allowed[0] ?? wanted));
function fit(s: Settings, c: SourceCaps | null): Settings {
  if (!c) return s;
  const near = c.resolutions.includes(s.resolution)
    ? s.resolution
    : (c.resolutions.find((r) => r >= s.resolution) ?? c.resolutions.at(-1) ?? s.resolution);
  return {
    ...s,
    resolution: near,
    colorMode: pick(s.colorMode, c.colorModes),
    format: pick(s.format, c.formats),
    intent: pick(s.intent, c.intents),
    region: pick(
      s.region,
      ScanRegion.options.filter((r) => regionFits(r, c)),
    ),
  };
}

// The iOS share sheet (Photos, Files, Mail) takes files; other browsers have no file sharing.
const canShareFiles = (mime: string): boolean =>
  typeof navigator.share === "function" &&
  typeof navigator.canShare === "function" &&
  navigator.canShare({ files: [new File([], "scan", { type: mime })] });

function Opt<T extends string | number>({ value, label }: { value: T; label: string }) {
  return <option value={value}>{label}</option>;
}

function ScanForm({
  info,
  onScanned,
}: {
  info: Extract<z.infer<typeof ScanInfo>, { configured: true }>;
  onScanned: (s: File_[]) => void;
}) {
  const toast = useToast();
  const [raw, setRaw] = useState<Settings>(() => loadSetting(STORAGE_KEY, ScanSettings) ?? DOCUMENT);
  const [busy, setBusy] = useState(false);
  const sourceCaps = info.capabilities
    ? raw.source === "Platen"
      ? info.capabilities.platen
      : info.capabilities.adf
    : null;
  const s = fit(raw, sourceCaps);
  const set = (patch: Partial<Settings>) => {
    const next = { ...raw, ...patch };
    setRaw(next);
    saveSetting(STORAGE_KEY, next);
  };
  const feederLoaded = info.adfState === "ScannerAdfLoaded";
  const hasFeeder = info.capabilities ? info.capabilities.adf !== null : true;
  const hasGlass = info.capabilities ? info.capabilities.platen !== null : true;
  const feederEmpty = s.source === "Adf" && !feederLoaded;
  const colors = sourceCaps?.colorModes ?? ScanColorMode.options;
  const formats = sourceCaps?.formats ?? ScanFormat.options;
  const intents = sourceCaps?.intents ?? ScanIntent.options;
  const resolutions = sourceCaps?.resolutions ?? FALLBACK_RESOLUTIONS;
  const regions = ScanRegion.options.filter((r) => regionFits(r, sourceCaps));
  const scanBusy = busy || info.scanning || info.state === "Processing";
  const blocked = !info.reachable || feederEmpty || scanBusy;

  const go = async () => {
    setBusy(true);
    try {
      const r = await api("/api/scan", ScanResult, { method: "POST", body: s });
      toast(`Scanned ${r.scans.length === 1 ? (r.scans[0]?.name ?? "1 file") : `${r.scans.length} files`}`);
      onScanned(r.scans);
    } catch (err) {
      toast(errorMessage(err), "bad");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        void go();
      }}
    >
      <div className="scan-presets" role="group" aria-label="Presets">
        {PRESETS.map((p) => (
          <button
            key={p.name}
            type="button"
            className="btn"
            onClick={() => (setRaw(p.settings), saveSetting(STORAGE_KEY, p.settings))}
          >
            {p.name}
          </button>
        ))}
      </div>
      <Pick label="Source" value={s.source} onChange={(v) => set({ source: v === "Adf" ? "Adf" : "Platen" })}>
        {hasGlass ? <Opt value="Platen" label="Glass" /> : null}
        {hasFeeder ? (
          <option value="Adf" disabled={!feederLoaded && s.source !== "Adf"}>
            Document feeder
          </option>
        ) : null}
      </Pick>
      {feederEmpty ? (
        <p className="muted small">The feeder is empty. Load paper, or switch to the glass.</p>
      ) : !feederLoaded && hasFeeder ? (
        <p className="muted small">The document feeder needs paper loaded.</p>
      ) : null}
      <Pick
        label="Color"
        value={s.colorMode}
        onChange={(v) => set({ colorMode: ScanColorMode.catch("Grayscale8").parse(v) })}
      >
        {colors.map((c) => (
          <Opt key={c} value={c} label={COLORS[c]} />
        ))}
      </Pick>
      <Pick label="Resolution" value={String(s.resolution)} onChange={(v) => set({ resolution: Number(v) })}>
        {resolutions.map((r) => (
          <Opt key={r} value={r} label={`${r} dpi`} />
        ))}
      </Pick>
      <Pick
        label="Format"
        value={s.format}
        onChange={(v) => set({ format: ScanFormat.catch("application/pdf").parse(v) })}
      >
        {formats.map((f) => (
          <Opt key={f} value={f} label={FORMATS[f]} />
        ))}
      </Pick>
      {s.source === "Adf" && s.format === "image/jpeg" ? (
        <p className="muted small">Each page becomes its own JPEG. Choose PDF for one multi-page file.</p>
      ) : null}
      <Pick label="Type" value={s.intent} onChange={(v) => set({ intent: ScanIntent.catch("Document").parse(v) })}>
        {intents.map((i) => (
          <Opt key={i} value={i} label={INTENTS[i]} />
        ))}
      </Pick>
      <Pick label="Size" value={s.region} onChange={(v) => set({ region: ScanRegion.catch("a4").parse(v) })}>
        {regions.map((r) => (
          <Opt key={r} value={r} label={r === "full" && s.source === "Adf" ? "Full page" : REGIONS[r]} />
        ))}
      </Pick>
      <button type="submit" className="btn btn-primary scan-go" disabled={blocked}>
        {busy ? "Scanning…" : "Scan"}
      </button>
      {busy ? (
        <p className="muted small" role="status">
          Scanning… up to a minute at 600 dpi
        </p>
      ) : !info.reachable ? (
        <p className="muted small">The scanner is off or unreachable. Switch it on to scan.</p>
      ) : null}
    </form>
  );
}

function StatusLine({ info }: { info: Extract<z.infer<typeof ScanInfo>, { configured: true }> }) {
  const busy = info.scanning || info.state === "Processing";
  return (
    <div className="scan-status">
      {!info.reachable ? (
        <Badge tone="warn">Off or unreachable</Badge>
      ) : busy ? (
        <Badge tone="info">Busy</Badge>
      ) : info.state === "Idle" ? (
        <Badge tone="ok">Scanner ready</Badge>
      ) : (
        <Badge tone="warn">Scanner {info.state?.toLowerCase() ?? "state unknown"}</Badge>
      )}
      {info.reachable && info.adfState ? (
        info.adfState === "ScannerAdfLoaded" ? (
          <Badge tone="ok">Paper loaded</Badge>
        ) : info.adfState === "ScannerAdfEmpty" ? (
          <Badge tone="muted">Feeder empty</Badge>
        ) : (
          <Badge tone="warn">Feeder: {info.adfState.replace(/^ScannerAdf/, "")}</Badge>
        )
      ) : null}
    </div>
  );
}

const fileUrl = (s: File_, download = false) => `/api/scans/${s.id}/file${download ? "?download=1" : ""}`;

// Page proportions from the region named in the summary (width / height).
const RATIOS: [string, string][] = [
  ["A4", "210 / 297"],
  ["Letter", "8.5 / 11"],
  ["A5", "148 / 210"],
  ["10x15 photo", "2 / 3"],
  ["Full glass", "2550 / 3508"],
];
const ratioOf = (scan: File_): string => RATIOS.find(([label]) => scan.summary.endsWith(label))?.[1] ?? "210 / 297";

function Preview({ scan }: { scan: File_ }) {
  return (
    <figure className="scan-result">
      <figcaption className="muted small">
        {scan.name}: {scan.summary}
      </figcaption>
      <div className="scan-preview" style={{ aspectRatio: ratioOf(scan) }}>
        {scan.mime === "image/jpeg" ? (
          <img src={fileUrl(scan)} alt={scan.name} />
        ) : (
          <object type="application/pdf" data={fileUrl(scan)} aria-label={scan.name} />
        )}
      </div>
      <div className="scan-actions">
        {/* Many browsers render an <object> PDF blank, so the link is always offered. */}
        <a className="btn" href={fileUrl(scan)} target="_blank" rel="noreferrer">
          Open
        </a>
        <a className="btn" href={fileUrl(scan, true)} download>
          Download
        </a>
      </div>
    </figure>
  );
}

// iOS Safari only lets navigator.share run inside the tap's user activation, so the file is fetched ahead of time.
// Only the shown scan has a Share button ("Preparing…" until its file arrives, "Retry" if the fetch failed).
function ScanRow({
  scan,
  share,
  onSelect,
  onChanged,
}: {
  scan: File_;
  share: { file: File | null; failed: boolean; retry: () => void } | null;
  onSelect: () => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [copies, setCopies] = useState("1");
  const [twoSided, setTwoSided] = useState(false);
  const [busy, setBusy] = useState(false);
  const n = Number(copies);
  const validCopies = Number.isInteger(n) && n >= 1 && n <= 99;
  const run = async (task: () => Promise<string | null>) => {
    setBusy(true);
    try {
      const msg = await task();
      if (msg) toast(msg);
    } catch (err) {
      toast(errorMessage(err), "bad");
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const shareNow = () => {
    if (!share?.file) return;
    // Called synchronously from the click: no await may come before navigator.share.
    navigator.share({ files: [share.file], title: scan.name }).catch((e: unknown) => {
      if (!(e instanceof DOMException && e.name === "AbortError")) toast(errorMessage(e), "bad");
    });
  };
  const print = () =>
    run(async () => {
      await api(`/api/scans/${scan.id}/print`, PrintSubmitResult, {
        method: "POST",
        body: { copies: n, sides: twoSided ? "two-sided-long-edge" : "one-sided" },
      });
      // A switched-off printer keeps the job; say so instead of implying it is printing.
      const status = await api("/api/print", PrintStatus).catch(() => null);
      return status?.configured && status.printerOn === false
        ? "Queued: the printer is off, it prints once it's switched on"
        : `Sent ${scan.name} to the printer queue`;
    });
  const remove = () =>
    run(async () => {
      await api(`/api/scans/${scan.id}`, z.null(), { method: "DELETE" });
      return `Deleted ${scan.name}`;
    });
  return (
    <li className="row scan-row">
      <span className="row-main">
        <button type="button" className="scan-title" onClick={onSelect} aria-label={`Preview ${scan.name}`}>
          {scan.name}
        </button>
        <span className="muted small">
          {bytes(scan.bytes)}, {scan.pages} {scan.pages === 1 ? "page" : "pages"}, <Time iso={scan.createdAt} />,{" "}
          {scan.summary}
        </span>
        {!validCopies ? (
          <span className="field-error" role="alert">
            Copies must be a whole number from 1 to 99
          </span>
        ) : null}
      </span>
      <span className="scan-actions">
        <a className="btn" href={fileUrl(scan, true)} download aria-label={`Download ${scan.name}`}>
          Download
        </a>
        {share ? (
          <button
            type="button"
            className="btn"
            aria-label={`${!share.file && share.failed ? "Retry sharing" : "Share"} ${scan.name}`}
            disabled={!share.file && !share.failed}
            onClick={share.file ? shareNow : share.retry}
          >
            {share.file ? "Share" : share.failed ? "Retry" : "Preparing…"}
          </button>
        ) : null}
        <label className="scan-copies">
          <span>Copies</span>
          <input
            type="number"
            min={1}
            max={99}
            value={copies}
            aria-label={`Copies of ${scan.name}`}
            aria-invalid={!validCopies}
            onChange={(e) => setCopies(e.target.value)}
          />
        </label>
        {scan.pages > 1 ? (
          <label className="scan-copies">
            <input type="checkbox" checked={twoSided} onChange={(e) => setTwoSided(e.target.checked)} />
            <span>Two-sided</span>
          </label>
        ) : null}
        <button
          type="button"
          className="btn"
          aria-label={`Print ${scan.name}`}
          disabled={busy || !validCopies}
          onClick={() => void print()}
        >
          Print copy
        </button>
        <button
          type="button"
          className="btn scan-del"
          aria-label={`Delete ${scan.name}`}
          disabled={busy}
          onClick={() => void remove()}
        >
          Delete
        </button>
      </span>
    </li>
  );
}

const SHARE_MAX_BYTES = 25 * 1024 * 1024; // larger scans are download-only

export function ScanPage() {
  const info = useScanInfo();
  const list = useScans();
  const qc = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: keys.scans });
    void qc.invalidateQueries({ queryKey: keys.scan });
  };
  // The scanner keeps reporting Processing for a moment after the last page; look again soon rather than at the next poll.
  const refreshAfterScan = () => {
    refresh();
    for (const ms of [2000, 5000]) setTimeout(() => void qc.invalidateQueries({ queryKey: keys.scan }), ms);
  };
  const scans = list.data?.scans ?? [];
  const shown = scans.find((s) => s.id === selected) ?? scans[0];
  // iOS Safari needs the File in hand when the share button is tapped, so the shown scan's file is fetched ahead of
  // time: only that one, only up to SHARE_MAX_BYTES, and never twice.
  const [files, setFiles] = useState<Map<string, File>>(new Map());
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const shareable = shown !== undefined && shown.bytes <= SHARE_MAX_BYTES && canShareFiles(shown.mime);
  const listed = scans.map((s) => s.id).join();
  useEffect(() => {
    setFiles((cur) => {
      const keep = [...cur].filter(([id]) => listed.split(",").includes(id));
      return keep.length === cur.size ? cur : new Map(keep);
    });
  }, [listed]);
  useEffect(() => {
    if (!shown || !shareable || files.has(shown.id)) return;
    const ctl = new AbortController();
    setFailed(false);
    fetch(fileUrl(shown), { credentials: "same-origin", signal: ctl.signal })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`status ${r.status}`))))
      .then((blob) => setFiles((cur) => new Map(cur).set(shown.id, new File([blob], shown.name, { type: shown.mime }))))
      .catch(() => {
        if (!ctl.signal.aborted) setFailed(true);
      });
    return () => ctl.abort();
    // `files` is only read to skip a fetch already done; the effect reruns by scan or by Retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown?.id, shareable, attempt]);
  const d = info.data;
  return (
    <>
      <PageHeader title="Scan" />
      {info.isPending ? (
        <Loading label="Loading scanner" />
      ) : d && !d.configured ? (
        <Empty title="Scanning is not set up">
          {d.reason} Set SCANNER_URL in the hub environment to the scanner&apos;s eSCL address.
        </Empty>
      ) : (
        <>
          {d?.configured ? <StatusLine info={d} /> : null}
          {!d?.configured && info.isError ? (
            <ErrorState error={info.error} onRetry={() => void info.refetch()} />
          ) : null}
          <div className="scan-layout">
            {d?.configured ? (
              <Section title="Scan a page">
                <ScanForm
                  info={d}
                  onScanned={(s) => {
                    setSelected(s[0]?.id ?? null);
                    refreshAfterScan();
                  }}
                />
              </Section>
            ) : null}
            {shown ? (
              <Section title="Result">
                <Preview scan={shown} />
              </Section>
            ) : null}
          </div>
          <Section title="Recent scans">
            {list.isPending ? (
              <Loading label="Loading scans" />
            ) : list.isError ? (
              <ErrorState error={list.error} onRetry={() => void list.refetch()} />
            ) : scans.length === 0 ? (
              <Empty title="No scans yet" />
            ) : (
              <ul className="rows">
                {scans.map((s) => (
                  <ScanRow
                    key={s.id}
                    scan={s}
                    share={
                      shareable && s.id === shown?.id
                        ? { file: files.get(s.id) ?? null, failed, retry: () => setAttempt((n) => n + 1) }
                        : null
                    }
                    onSelect={() => setSelected(s.id)}
                    onChanged={refresh}
                  />
                ))}
              </ul>
            )}
          </Section>
        </>
      )}
    </>
  );
}
