import type { PaperDetail } from "./api";

type Paper = Pick<PaperDetail["paper"], "oa" | "doi" | "title" | "location">;

// Locations come from third-party metadata. Never put an arbitrary scheme in an anchor.
function locationUrl(raw?: string) {
  if (!raw || !/^https?:\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || !url.hostname.includes(".")) return null;
    if (!url.search && !url.hash && url.pathname === "/") return null;
    return url;
  } catch {
    return null;
  }
}

function doiUrl(doi: string | null) {
  if (!doi || !/^10\.\d{4,9}\/\S+$/.test(doi)) return null;
  // A # or ? in the identifier belongs to the path, not a fragment or query.
  const url = new URL("https://doi.org");
  url.pathname = doi.replace(/\\/g, "%5C").replace(/%(?![0-9a-f]{2})/gi, "%25");
  return url;
}

export function paperLinks(p: Paper) {
  const links = [];
  const location = locationUrl(p.location?.url);
  const doi = doiUrl(p.doi);
  // Compare the raw identifier too. Some sources leave # and ? unescaped.
  const sameDoi = doi && location && /^(dx\.)?doi\.org$/i.test(location.hostname) &&
    (location.pathname.toLowerCase() === doi.pathname.toLowerCase() ||
      p.location?.url.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").toLowerCase() === p.doi?.toLowerCase());
  if (location) {
    const open = p.location?.is_open;
    links.push({
      href: sameDoi ? doi.href : location.href,
      label: open ? "Read paper" : "Source page",
      title: open ? `Open-access copy on ${location.hostname}` : `${location.hostname} · May require a subscription`,
    });
  }
  if (doi && !sameDoi) {
    links.push({ href: doi.href, label: location ? "DOI" : "Paper page", title: "DOI · May require a subscription" });
  }
  links.push({
    href: `/api/conv/${p.oa - 1}`,
    label: "Open conversation",
    title: "View the full exported Markdown conversation",
  });
  return links;
}
