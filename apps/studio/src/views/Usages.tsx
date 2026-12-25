import { count } from "../ui";

/** One place that names something, with a way to it where Studio has one. */
export interface UsageItem {
  key: string;
  label: string;
  /** The source file and pointer. */
  where: string;
  detail?: string;
  onOpen?: () => void;
}

/** Where a name is used: counted, and each place with a link. It serves any named thing. */
export function Usages({ name, items }: { name: string; items: UsageItem[] }) {
  if (!items.length) return <p className="muted">{name} is used nowhere.</p>;
  return (
    <div className="usages">
      <p>
        {name} is used in {count(items.length, "place")}.
      </p>
      <ul className="plain-list usage-list">
        {items.map((item) => (
          <li key={item.key}>
            {item.onOpen ? (
              <button type="button" className="link-button" onClick={item.onOpen}>
                {item.label}
              </button>
            ) : (
              <span>{item.label}</span>
            )}
            <code>{item.where}</code>
            {item.detail ? <span className="muted">{item.detail}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
