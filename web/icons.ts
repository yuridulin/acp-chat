const ICONS = {
  brand:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M3 3.5L8 2l5 1.5v5.8L8 14l-5-4.7V3.5z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/><circle cx="8" cy="7.5" r="1.5" fill="currentColor"/></svg>',
  plus:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  close:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  search:
    '<svg viewBox="0 0 16 16" fill="none"><circle cx="7" cy="7" r="4.2" stroke="currentColor" stroke-width="1.35"/><path d="M10.2 10.2L13.2 13.2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>',
  filter:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M2.5 4.2h11M4.5 8h7M6.5 11.8h3" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>',
  folder:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M2 4.2c0-.6.4-1 1-1h3.3l1.3 1.5H13c.6 0 1 .4 1 1v6.1c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1V4.2z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>',
  folderPlus:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M2 4.2c0-.6.4-1 1-1h3.3l1.3 1.5H13c.6 0 1 .4 1 1v6.1c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1V4.2z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><path d="M8 7v3.6M6.2 8.8h3.6" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>',
  file:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M4 2.2h5.2L12.5 5.5v8.3H4V2.2z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 2.2v3.4h3.4" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
  fileCode:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M4 2.2h5.2L12.5 5.5v8.3H4V2.2z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M7 8.2L5.6 9.6 7 11M9.5 8.2l1.4 1.4L9.5 11" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  chat:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M2.5 3.5h11v7.5H6l-3.5 2.5V3.5z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>',
  terminal:
    '<svg viewBox="0 0 16 16" fill="none"><rect x="2" y="2.8" width="12" height="10.4" rx="1.6" stroke="currentColor" stroke-width="1.25"/><path d="M4.6 6.2L6.8 8 4.6 9.8M8.2 9.8h3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  diff:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M8 3.2v5.6M5.2 6h5.6M5.2 12h5.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>',
  branch:
    '<svg viewBox="0 0 16 16" fill="none"><circle cx="5" cy="4" r="1.6" stroke="currentColor" stroke-width="1.25"/><circle cx="5" cy="12" r="1.6" stroke="currentColor" stroke-width="1.25"/><circle cx="11.5" cy="6" r="1.6" stroke="currentColor" stroke-width="1.25"/><path d="M5 5.6v4.8M11.5 7.6c0 2-1.8 2.4-6.5 2.8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>',
  chevronRight:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M6 3.8L10.2 8 6 12.2" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  chevronDown:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M3.8 6L8 10.2 12.2 6" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  arrowUp:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M8 12.6V3.4M4.2 7.2L8 3.4l3.8 3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  arrowDown:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M8 3.4v9.2M4.2 8.8L8 12.6l3.8-3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  stop:
    '<svg viewBox="0 0 16 16"><rect x="4.3" y="4.3" width="7.4" height="7.4" rx="1.4" fill="currentColor"/></svg>',
  copy:
    '<svg viewBox="0 0 16 16" fill="none"><rect x="5.2" y="5.2" width="7.8" height="7.8" rx="1.2" stroke="currentColor" stroke-width="1.2"/><path d="M3 10.5V3.5c0-.6.4-1 1-1h7" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
  check:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M3.3 8.4l3 3L12.8 4.8" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  reply:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M6.5 4.2L2.8 7.8l3.7 3.6M3.2 7.8h6.3c2.2 0 3.7 1.2 3.7 3.4v1" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  rewind:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M4.2 5.2H10a3.3 3.3 0 1 1 0 6.6H6.5M6.4 3L4 5.2l2.4 2.2" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  thumbsUp:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M5.5 7.2L8 2.8c.7 0 1.3.6 1.2 1.3L8.8 6.8h3.5c.8 0 1.3.7 1.1 1.5l-1 4.2c-.2.6-.7 1-1.3 1H5.5V7.2zM3 7.2h2.5v6.3H3z" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/></svg>',
  thumbsDown:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M10.5 8.8L8 13.2c-.7 0-1.3-.6-1.2-1.3l.4-2.7H3.7c-.8 0-1.3-.7-1.1-1.5l1-4.2c.2-.6.7-1 1.3-1h5.6v6.3zM13 8.8h-2.5V2.5H13z" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/></svg>',
  ellipsis:
    '<svg viewBox="0 0 16 16"><circle cx="3.6" cy="8" r="1.2" fill="currentColor"/><circle cx="8" cy="8" r="1.2" fill="currentColor"/><circle cx="12.4" cy="8" r="1.2" fill="currentColor"/></svg>',
  paperclip:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M10.8 4.8L5.6 10a1.6 1.6 0 1 0 2.3 2.3l5.5-5.5a3.1 3.1 0 1 0-4.4-4.4L3.4 8a4.6 4.6 0 0 0 6.5 6.5l4.2-4.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
  infinity:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M5 5.6c-1.5 0-2.6 1.1-2.6 2.4S3.5 10.4 5 10.4c1.8 0 4.2-4.8 6-4.8 1.5 0 2.6 1.1 2.6 2.4s-1.1 2.4-2.6 2.4c-1.8 0-4.2-4.8-6-4.8z" stroke="currentColor" stroke-width="1.3"/></svg>',
  plan:
    '<svg viewBox="0 0 16 16" fill="none"><rect x="3" y="2.2" width="10" height="11.6" rx="1.4" stroke="currentColor" stroke-width="1.25"/><path d="M5.5 5.6h5M5.5 8.2h5M5.5 10.8h3.2" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>',
  todo:
    '<svg viewBox="0 0 16 16" fill="none"><rect x="2.5" y="2.5" width="11" height="11" rx="1.8" stroke="currentColor" stroke-width="1.25"/><path d="M5 7.8l1.8 1.8L10.8 5.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  warning:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M8 2.2L14.2 13H1.8L8 2.2z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><path d="M8 6.3v3.2M8 11.4v.4" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>',
  bug:
    '<svg viewBox="0 0 16 16" fill="none"><rect x="5" y="5" width="6" height="7.5" rx="3" stroke="currentColor" stroke-width="1.25"/><path d="M6.2 5V4a1.8 1.8 0 0 1 3.6 0v1M2.5 7.2H5M11 7.2h2.5M2.5 10.2H5M11 10.2h2.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
  settings:
    '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="2.2" stroke="currentColor" stroke-width="1.25"/><path d="M8 2.2v1.5M8 12.3v1.5M2.2 8h1.5M12.3 8h1.5M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9L11 5M5 11l-1.1 1.1" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>',
  sidebarLeft:
    '<svg viewBox="0 0 16 16" fill="none"><rect x="2" y="2.6" width="12" height="10.8" rx="1.5" stroke="currentColor" stroke-width="1.25"/><path d="M6.2 2.8v10.4" stroke="currentColor" stroke-width="1.25"/></svg>',
  sidebarRight:
    '<svg viewBox="0 0 16 16" fill="none"><rect x="2" y="2.6" width="12" height="10.8" rx="1.5" stroke="currentColor" stroke-width="1.25"/><path d="M9.8 2.8v10.4" stroke="currentColor" stroke-width="1.25"/></svg>',
  panels:
    '<svg viewBox="0 0 16 16" fill="none"><rect x="2" y="2.6" width="12" height="10.8" rx="1.5" stroke="currentColor" stroke-width="1.25"/><path d="M6.2 2.8v10.4M6.4 8h7.4" stroke="currentColor" stroke-width="1.25"/></svg>',
  moon:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M12.6 10.2A5.2 5.2 0 0 1 5.8 3.4a5.3 5.3 0 1 0 6.8 6.8z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>',
  sun:
    '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="2.8" stroke="currentColor" stroke-width="1.25"/><path d="M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.8 3.8L5 5M11 11l1.2 1.2M12.2 3.8L11 5M5 11l-1.2 1.2" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>',
  pin:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M9.8 2.8l3.4 3.4-1.8 1.2-.8 3.2L8 8 4.8 11.2M5.4 5.4l3.2-.8 1.2-1.8z" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  trash:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M3.2 4.4h9.6M6.2 4.4V3h3.6v1.4M4.6 4.4l.6 8.6h5.6l.6-8.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  edit:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M3 12.8l.8-3.2L10.6 2.8l2.6 2.6-6.8 6.8L3 12.8z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
  openFile:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M6.5 3.5H3.5v9h9v-3M9 2.5h4.5V7M13.2 2.8L7.5 8.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  refresh:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M13 8a5 5 0 1 1-1.3-3.4M13 2.8v2.8h-2.8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  minus:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M3.5 8h9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  checkCircle:
    '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2"/><path d="M5.6 8.2l1.6 1.6 3.2-3.4" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  circle:
    '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5.2" stroke="currentColor" stroke-width="1.25"/></svg>',
  circleProgress:
    '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5.2" stroke="currentColor" stroke-width="1.25" stroke-dasharray="20 14" stroke-linecap="round"/><circle cx="8" cy="8" r="2" fill="currentColor"/></svg>',
  sparkle:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M8 2.2v11.6M2.2 8h11.6M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>',
  code:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M5.5 4.8L2.4 8l3.1 3.2M10.5 4.8L13.6 8l-3.1 3.2M9 3.4L7 12.6" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  eye:
    '<svg viewBox="0 0 16 16" fill="none"><path d="M1.6 8s2.3-4.2 6.4-4.2S14.4 8 14.4 8s-2.3 4.2-6.4 4.2S1.6 8 1.6 8z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><circle cx="8" cy="8" r="1.8" stroke="currentColor" stroke-width="1.25"/></svg>',
} as const

export type IconName = keyof typeof ICONS

export function icon(name: IconName, className = ''): HTMLSpanElement {
  const span = document.createElement('span')
  span.className = className === '' ? 'icon' : `icon ${className}`
  span.dataset.icon = name
  span.setAttribute('aria-hidden', 'true')
  span.innerHTML = ICONS[name]
  return span
}

export function setIcon(target: HTMLElement, name: IconName): void {
  target.dataset.icon = name
  target.setAttribute('aria-hidden', 'true')
  target.innerHTML = ICONS[name]
}

export function hydrateIcons(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-icon]').forEach((node) => {
    const name = node.dataset.icon
    if (name !== undefined && name in ICONS) {
      setIcon(node, name as IconName)
    }
  })
}
