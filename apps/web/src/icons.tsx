const PATHS = {
  scanner: "M2.5 7.5h11v4h-11zM4.5 7.5l1-4h5l1 4M4.5 9.5h7",
  printer: "M4.5 6V2.5h7V6M4.5 11.5h-2v-5h11v5h-2M4.5 9.5h7v4h-7z",
  host: "M3 4h10v7H3zM6 13.5h4M8 11v2.5",
  queue: "M2.5 5 8 2.5 13.5 5 8 7.5ZM2.5 8 8 10.5 13.5 8M2.5 11 8 13.5 13.5 11",
  disk: "M3 4.5C3 3.4 5.2 2.5 8 2.5s5 .9 5 2v7c0 1.1-2.2 2-5 2s-5-.9-5-2zM3 8c0 1.1 2.2 2 5 2s5-.9 5-2",
  folder: "M2.5 4.5h4l1.5 1.5h5.5v6.5h-11z",
  ci: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM5.5 8.2 7.2 9.8 10.6 6.2",
  cloud: "M4.5 12a3 3 0 0 1-.3-6 4 4 0 0 1 7.6 1A2.6 2.6 0 0 1 11.5 12z",
  pulse: "M2 8h3l1.5-4 3 8L11 8h3",
  alert: "M8 2.5 14 13H2zM8 6.5v3M8 11.2v.1",
  key: "M10 6.5a3 3 0 1 0-2.7 3L8 10l1 1 1 .2.3 1.3 1.2.1.5-1.2L10 8.6",
  thread: "M2.5 3.5h11v7h-5l-3 2.5v-2.5h-3z",
  skill: "M8 2l1.4 3.6L13 7l-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.4z",
  chip: "M4.5 4.5h7v7h-7zM6.5 2v2.5M9.5 2v2.5M6.5 11.5V14M9.5 11.5V14M2 6.5h2.5M2 9.5h2.5M11.5 6.5H14M11.5 9.5H14",
  globe: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM2.5 8h11M8 2.5c2 2 2 9 0 11M8 2.5c-2 2-2 9 0 11",
  refresh: "M13 3.5v3h-3M3 12.5v-3h3M12.4 6.5A4.8 4.8 0 0 0 4 5M3.6 9.5A4.8 4.8 0 0 0 12 11",
  chevron: "M6 3.5 10.5 8 6 12.5",
  git: "M5 3v7M5 12.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM11 6.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM11 6.5c0 3-6 1.5-6 3.5",
  bolt: "M9 2 4 9h3.5L7 14l5-7H8.5z",
  list: "M5 4h8M5 8h8M5 12h8M2.5 4h.1M2.5 8h.1M2.5 12h.1",
  gauge: "M2.5 11a5.5 5.5 0 1 1 11 0M8 11l2.5-3.5",
  sun: "M8 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1",
} as const;
export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 14 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
