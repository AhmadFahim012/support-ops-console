/** Small inline SVG icons (stroke style), so the UI needs no icon dependency. */
type P = { size?: number; className?: string };

const base = (size = 16, className?: string) => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  className: ["icon", className].filter(Boolean).join(" "),
  "aria-hidden": true,
});

export const IconCheck = ({ size, className }: P) => (
  <svg {...base(size, className)}><path d="M20 6 9 17l-5-5" /></svg>
);
export const IconX = ({ size, className }: P) => (
  <svg {...base(size, className)}><path d="M18 6 6 18M6 6l12 12" /></svg>
);
export const IconAlert = ({ size, className }: P) => (
  <svg {...base(size, className)}><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4M12 17h.01" /></svg>
);
export const IconInfo = ({ size, className }: P) => (
  <svg {...base(size, className)}><circle cx="12" cy="12" r="10" /><path d="M12 16v-4M12 8h.01" /></svg>
);
export const IconInbox = ({ size, className }: P) => (
  <svg {...base(size, className)}><path d="M22 12h-6l-2 3h-4l-2-3H2" /><path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1z" /></svg>
);
export const IconDatabase = ({ size, className }: P) => (
  <svg {...base(size, className)}><ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14c0 1.7 4 3 9 3s9-1.3 9-3V5" /><path d="M3 12c0 1.7 4 3 9 3s9-1.3 9-3" /></svg>
);
export const IconPlus = ({ size, className }: P) => (
  <svg {...base(size, className)}><path d="M12 5v14M5 12h14" /></svg>
);
export const IconShield = ({ size, className }: P) => (
  <svg {...base(size, className)}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /><path d="m9 12 2 2 4-4" /></svg>
);
export const IconBot = ({ size, className }: P) => (
  <svg {...base(size, className)}><rect x="3" y="8" width="18" height="12" rx="2" /><path d="M12 8V4M8 4h8" /><path d="M9 13v2M15 13v2" /></svg>
);
export const IconRefresh = ({ size, className }: P) => (
  <svg {...base(size, className)}><path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" /></svg>
);
