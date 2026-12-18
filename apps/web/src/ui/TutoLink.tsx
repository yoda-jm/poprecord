import type { ReactNode } from "react";

import { tr } from "../i18n";
/** link to a tutorial video (/tutos#epN), in a new tab so a recording in progress is never lost */
export function TutoLink({ ep, children }: { ep?: number; children?: ReactNode }) {
  return (
    <a
      className="tuto-link"
      href={ep ? `/tutos#ep${ep}` : "/tutos"}
      target="_blank"
      rel="noopener"
      title={tr("Ouvre le tuto vidéo dans un nouvel onglet")}
    >
      {children ?? tr("📺 Vidéo")}
    </a>
  );
}
