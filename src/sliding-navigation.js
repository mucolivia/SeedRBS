// A presentational directive. Existing navigation buttons retain their events and semantics.
const controllers = new WeakMap()

function createIndicator(nav) {
  const indicator = document.createElement('span')
  indicator.className = 'nav-active-indicator'
  indicator.setAttribute('aria-hidden', 'true')
  nav.prepend(indicator)
  const motion = matchMedia('(prefers-reduced-motion: reduce)')
  let frame = 0
  let animation
  let initialized = false
  let lastTarget
  let lastBox

  function update() {
    frame = 0
    const target = nav.querySelector('.nav-slot > button.active')
    if (!target) { indicator.hidden = true; initialized = false; return }
    indicator.hidden = false
    const navRect = nav.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()
    const x = targetRect.left - navRect.left + nav.scrollLeft - nav.clientLeft
    const y = targetRect.top - navRect.top + nav.scrollTop - nav.clientTop
    const width = targetRect.width
    const height = targetRect.height
    const previous = initialized ? indicator.getBoundingClientRect() : null
    const changed = !lastBox || Math.abs(lastBox.x - x) > .5 || Math.abs(lastBox.y - y) > .5 || Math.abs(lastBox.width - width) > .5 || Math.abs(lastBox.height - height) > .5
    if (!changed) return
    animation?.cancel()
    indicator.style.width = `${width}px`
    indicator.style.height = `${height}px`
    indicator.style.transform = `translate(${x}px, ${y}px)`
    // FLIP keeps layout dimensions static; only transform is animated.
    if (previous && lastTarget !== target && !motion.matches) {
      const oldX = previous.left - navRect.left + nav.scrollLeft - nav.clientLeft
      const oldY = previous.top - navRect.top + nav.scrollTop - nav.clientTop
      animation = indicator.animate([
        { transform: `translate(${oldX}px, ${oldY}px) scale(${previous.width / width}, ${previous.height / height})` },
        { transform: `translate(${x}px, ${y}px) scale(1, 1)` },
      ], { duration: 240, easing: 'cubic-bezier(.22, 1, .36, 1)' })
    }
    initialized = true
    lastTarget = target
    lastBox = { x, y, width, height }
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(update)
  }
  function reduceMotionChanged() { if (motion.matches) animation?.cancel(); schedule() }
  const resize = new ResizeObserver(schedule)
  resize.observe(nav)
  for (const button of nav.querySelectorAll('.nav-slot > button')) resize.observe(button)
  const mutation = new MutationObserver(schedule)
  mutation.observe(nav, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] })
  nav.addEventListener('scroll', schedule, { passive: true })
  window.addEventListener('resize', schedule, { passive: true })
  motion.addEventListener('change', reduceMotionChanged)
  schedule()
  return {
    schedule,
    destroy() {
      cancelAnimationFrame(frame)
      animation?.cancel()
      resize.disconnect()
      mutation.disconnect()
      nav.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      motion.removeEventListener('change', reduceMotionChanged)
      indicator.remove()
    },
  }
}

export const slidingNav = {
  mounted(nav, binding) { nav.dataset.activeTab = binding.value; controllers.set(nav, createIndicator(nav)) },
  updated(nav, binding) { nav.dataset.activeTab = binding.value; controllers.get(nav)?.schedule() },
  beforeUnmount(nav) { controllers.get(nav)?.destroy(); controllers.delete(nav) },
}
