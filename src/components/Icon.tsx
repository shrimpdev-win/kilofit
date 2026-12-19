const paths = {
  "plus": "M12 5v14M5 12h14",
  "folder": "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  "folderadd": "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 10.5v5M9.5 13h5",
  "image": "M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15.5 9.5h.01",
  "trash": "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  "search": "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4",
  "down": "M6 9l6 6 6-6",
  "list": "M4 6h16M4 12h16M4 18h16",
  "grid": "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  "shield": "M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z",
  "warn": "M12 4L2.5 20h19zM12 10v4M12 17h.01",
  "clock": "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM12 8v4l3 2",
  "check": "M5 12.5l4.5 4.5L19 7.5",
  "x": "M6 6l12 12M18 6L6 18",
  "empty": "M4 13h4l2 3h4l2-3h4M4 13l3-8h10l3 8v6H4z",
  "sliders": "M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4",
  "menu": "M4 7h16M4 12h16M4 17h16",
  "edit": "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
  "more": "M5 12h.01M12 12h.01M19 12h.01",
  "up": "M6 15l6-6 6 6",
  "left": "M15 6l-6 6 6 6",
  "right": "M9 6l6 6-6 6",
  "info": "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5.5M12 7.5h.01",
  "dup": "M9 9h11v11H9zM5 15V4h11",
  "retry": "M4 12a8 8 0 1 0 2.5-5.8M4 4v4.5h4.5",
  "store": "M4 10v10h16V10M3 10l2-6h14l2 6zM10 20v-6h4v6",
  "mail": "M3 6h18v12H3zM3 7l9 7 9-7",
  "globe": "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
  "crop": "M7 2v15h15M2 7h15v15",
  "feather": "M20 4C12 4 6 9 5 19M5 19c8 0 12-3 13-8M8 14h7",
  "fit": "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  "resize": "M4 14v6h6M20 10V4h-6M4 20l7-7M20 4l-7 7",
  "play": "M7 5l12 7-12 7z",
  "monitor": "M3 4h18v13H3zM8 21h8M12 17v4",
  "sun": "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2.5v2M12 19.5v2M4.6 4.6L6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4",
  "moon": "M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z",
} as const;

export type IconName = keyof typeof paths;

/** Windows 11 caption glyphs: 10×10 with 1px strokes centred on pixels. */
const captionPaths = {
  minimize: "M0 5.5h10",
  maximize: "M.5 .5h9v9h-9z",
  restore: "M2.5 2.5v-2h7v7h-2M.5 2.5h7v7h-7z",
  close: "M.5 .5l9 9M9.5 .5l-9 9",
} as const;

export function CaptionIcon({name}: {name: keyof typeof captionPaths}) {
  return <svg aria-hidden="true" className="wb-caption-glyph" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1"
    shapeRendering={name === "close" ? "geometricPrecision" : "crispEdges"}><path d={captionPaths[name]} /></svg>;
}

export function Icon({name, size = 16}: {name: IconName; size?: number}) {
  return <svg aria-hidden="true" className="wb-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}
