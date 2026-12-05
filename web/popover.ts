import { icon, type IconName } from './icons'

export type MenuItem =
  | { kind: 'sep' }
  | { kind: 'label'; text: string }
  | { kind: 'note'; text: string }
  | {
      kind?: 'item'
      label: string
      sub?: string
      icon?: IconName
      active?: boolean
      danger?: boolean
      disabled?: boolean
      onSelect: () => void
    }

let activeMenuCleanup: (() => void) | null = null

export function closeFloatingMenu(): void {
  if (activeMenuCleanup !== null) {
    const fn = activeMenuCleanup
    activeMenuCleanup = null
    fn()
  }
}

export function positionFloating(
  el: HTMLElement,
  anchor: DOMRect,
  prefer: 'below' | 'above' = 'below',
  align: 'left' | 'right' = 'left',
): void {
  const margin = 8
  const gap = 5
  const vw = window.innerWidth
  const vh = window.innerHeight
  el.style.maxHeight = ''
  const rect = el.getBoundingClientRect()

  let left = align === 'right' ? anchor.right - rect.width : anchor.left
  if (left + rect.width > vw - margin) left = vw - rect.width - margin
  if (left < margin) left = margin
  el.style.left = `${Math.round(left)}px`

  // The popover is pinned to the edge facing the anchor, so later content changes
  // (filtering, drill-down) grow away from the anchor instead of detaching from it.
  const spaceAbove = anchor.top - gap - margin
  const spaceBelow = vh - anchor.bottom - gap - margin
  let above = prefer === 'above'
  if (above && rect.height > spaceAbove && spaceBelow > spaceAbove) above = false
  else if (!above && rect.height > spaceBelow && spaceAbove > spaceBelow) above = true

  if (above) {
    el.style.top = 'auto'
    el.style.bottom = `${Math.round(vh - anchor.top + gap)}px`
    el.style.maxHeight = `${Math.max(120, Math.round(spaceAbove))}px`
  } else {
    el.style.bottom = 'auto'
    el.style.top = `${Math.round(anchor.bottom + gap)}px`
    el.style.maxHeight = `${Math.max(120, Math.round(spaceBelow))}px`
  }
  el.dataset.side = above ? 'above' : 'below'
}

export function openPopover(
  content: HTMLElement,
  anchor: HTMLElement | DOMRect,
  options: { prefer?: 'below' | 'above'; align?: 'left' | 'right'; bare?: boolean; onClose?: () => void } = {},
): () => void {
  closeFloatingMenu()

  const host = document.createElement('div')
  host.className = options.bare ? 'floating-menu floating-menu-bare' : 'floating-menu'
  host.append(content)
  document.body.append(host)

  const rect = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : anchor
  positionFloating(host, rect, options.prefer ?? 'below', options.align ?? 'left')

  const cleanup = (): void => {
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('resize', closeFloatingMenu)
    host.remove()
    options.onClose?.()
  }

  const onPointerDown = (event: PointerEvent): void => {
    const target = event.target
    if (target instanceof Node && host.contains(target)) return
    if (anchor instanceof HTMLElement && target instanceof Node && anchor.contains(target)) {
      closeFloatingMenu()
      return
    }
    closeFloatingMenu()
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeFloatingMenu()
    }
  }

  activeMenuCleanup = cleanup
  window.setTimeout(() => {
    if (activeMenuCleanup !== cleanup) return
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', closeFloatingMenu)
  }, 0)

  return closeFloatingMenu
}

export function openMenu(
  items: MenuItem[],
  anchor: HTMLElement | DOMRect,
  options: { prefer?: 'below' | 'above'; align?: 'left' | 'right'; className?: string } = {},
): void {
  const list = document.createElement('div')
  list.className = 'menu-list'
  if (options.className !== undefined) list.classList.add(options.className)
  list.setAttribute('role', 'menu')

  for (const item of items) {
    if (item.kind === 'sep') {
      const sep = document.createElement('div')
      sep.className = 'menu-sep'
      list.append(sep)
      continue
    }
    if (item.kind === 'label') {
      const label = document.createElement('div')
      label.className = 'menu-label'
      label.textContent = item.text
      list.append(label)
      continue
    }
    if (item.kind === 'note') {
      const note = document.createElement('div')
      note.className = 'menu-note'
      note.textContent = item.text
      list.append(note)
      continue
    }
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'menu-item'
    button.setAttribute('role', 'menuitem')
    if (item.danger) button.classList.add('danger')
    if (item.active) button.classList.add('active')
    if (item.disabled) button.disabled = true

    if (item.icon !== undefined) button.append(icon(item.icon))
    const text = document.createElement('span')
    text.className = 'menu-item-label'
    text.textContent = item.label
    button.append(text)
    if (item.sub !== undefined && item.sub !== '') {
      const sub = document.createElement('span')
      sub.className = 'menu-item-sub'
      sub.textContent = item.sub
      button.append(sub)
    } else if (item.active) {
      const check = icon('check', 'menu-item-check')
      button.append(check)
    }

    button.addEventListener('click', () => {
      closeFloatingMenu()
      item.onSelect()
    })
    list.append(button)
  }

  openPopover(list, anchor, options)
}

export function confirmDialog(options: {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div')
    overlay.className = 'confirm-dialog-overlay'

    const card = document.createElement('div')
    card.className = 'confirm-dialog-card'
    card.setAttribute('role', 'alertdialog')
    card.setAttribute('aria-modal', 'true')

    const title = document.createElement('h3')
    title.className = 'confirm-dialog-title'
    title.textContent = options.title

    const message = document.createElement('p')
    message.className = 'confirm-dialog-message'
    message.textContent = options.message

    const actions = document.createElement('div')
    actions.className = 'confirm-dialog-actions'

    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'btn'
    cancel.textContent = options.cancelLabel ?? 'Отмена'

    const confirm = document.createElement('button')
    confirm.type = 'button'
    confirm.className = options.danger ? 'btn btn-danger-solid' : 'btn btn-primary'
    confirm.textContent = options.confirmLabel ?? 'Подтвердить'

    actions.append(cancel, confirm)
    card.append(title, message, actions)
    overlay.append(card)
    document.body.append(overlay)

    const done = (result: boolean): void => {
      document.removeEventListener('keydown', onKeyDown, true)
      overlay.remove()
      resolve(result)
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        done(false)
      } else if (event.key === 'Enter') {
        event.preventDefault()
        done(true)
      }
    }

    cancel.addEventListener('click', () => done(false))
    confirm.addEventListener('click', () => done(true))
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) done(false)
    })
    document.addEventListener('keydown', onKeyDown, true)
    confirm.focus()
  })
}

export function promptDialog(options: {
  title: string
  message?: string
  value?: string
  placeholder?: string
  confirmLabel?: string
  cancelLabel?: string
}): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div')
    overlay.className = 'confirm-dialog-overlay'

    const card = document.createElement('div')
    card.className = 'confirm-dialog-card'
    card.setAttribute('role', 'dialog')
    card.setAttribute('aria-modal', 'true')

    const title = document.createElement('h3')
    title.className = 'confirm-dialog-title'
    title.textContent = options.title

    const message = document.createElement('p')
    message.className = 'confirm-dialog-message'
    if (options.message !== undefined && options.message !== '') {
      message.textContent = options.message
    } else {
      message.hidden = true
    }

    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'confirm-dialog-input'
    input.value = options.value ?? ''
    if (options.placeholder !== undefined) input.placeholder = options.placeholder
    input.setAttribute('aria-label', options.title)

    const actions = document.createElement('div')
    actions.className = 'confirm-dialog-actions'

    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'btn'
    cancel.textContent = options.cancelLabel ?? 'Отмена'

    const confirm = document.createElement('button')
    confirm.type = 'button'
    confirm.className = 'btn btn-primary'
    confirm.textContent = options.confirmLabel ?? 'Создать'

    actions.append(cancel, confirm)
    card.append(title, message, input, actions)
    overlay.append(card)
    document.body.append(overlay)

    const done = (result: string | null): void => {
      document.removeEventListener('keydown', onKeyDown, true)
      overlay.remove()
      resolve(result)
    }

    const submit = (): void => {
      const next = input.value.trim()
      if (next === '') {
        input.focus()
        return
      }
      done(next)
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        done(null)
      } else if (event.key === 'Enter') {
        event.preventDefault()
        submit()
      }
    }

    cancel.addEventListener('click', () => done(null))
    confirm.addEventListener('click', submit)
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) done(null)
    })
    document.addEventListener('keydown', onKeyDown, true)
    input.focus()
    input.select()
  })
}
