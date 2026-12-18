export function DocumentationLink({ path, label = "Help" }: { path: string; label?: string }) {
  return (
    <a
      className="rr-btn rr-btn-sm rr-btn-ghost"
      href={`https://librarian-docs.codeministry.net${path}`}
      target="_blank"
      rel="noreferrer"
    >
      {label}
    </a>
  );
}
