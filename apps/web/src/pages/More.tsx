import { Link } from "react-router";
import { Icon, type IconName } from "../icons.tsx";
import { PageHeader } from "../ui.tsx";

const ITEMS: { to: string; name: string; icon: IconName }[] = [
  { to: "/queue", name: "Agent queue", icon: "queue" },
  { to: "/storage", name: "Storage", icon: "disk" },
  { to: "/cluster", name: "Cluster", icon: "chip" },
  { to: "/dev", name: "Dev", icon: "git" },
  { to: "/usage", name: "Usage", icon: "bolt" },
  { to: "/skills", name: "Skills", icon: "skill" },
  { to: "/traces", name: "Traces", icon: "list" },
  { to: "/metrics", name: "Metrics", icon: "pulse" },
  { to: "/actions", name: "Actions", icon: "list" },
  { to: "/print", name: "Print", icon: "printer" },
  { to: "/scan", name: "Scan", icon: "scanner" },
  { to: "/settings", name: "Settings", icon: "gauge" },
];

export function MorePage() {
  return (
    <>
      <PageHeader title="More" />
      <ul className="more-list">
        {ITEMS.map((i) => (
          <li key={i.to}>
            <Link to={i.to}>
              <Icon name={i.icon} size={16} />
              <strong>{i.name}</strong>
              <Icon name="chevron" size={12} />
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}
