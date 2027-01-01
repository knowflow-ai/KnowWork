/** 每个滚动区共用两个观察器。可见页立即画，邻页等滚动稍停再画，离开缓冲区就释放。 */
type Listener = (requested: boolean) => void;

function pageObservers(root: Element | null) {
  const pages = new Map<
    Element,
    { listener: Listener; timer?: ReturnType<typeof setTimeout>; visible: boolean }
  >();
  const visible = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const page = pages.get(entry.target);
        if (!page) continue;
        page.visible = entry.isIntersecting;
        if (page.visible) {
          clearTimeout(page.timer);
          page.listener(true);
        }
      }
    },
    { root },
  );
  const nearby = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const page = pages.get(entry.target);
        if (!page) continue;
        clearTimeout(page.timer);
        if (!entry.isIntersecting) page.listener(false);
        else if (!page.visible) page.timer = setTimeout(() => page.listener(true), 150);
      }
    },
    { root, rootMargin: '100% 0px' },
  );
  return (node: Element, listener: Listener) => {
    pages.set(node, { listener, visible: false });
    visible.observe(node);
    nearby.observe(node);
    return () => {
      clearTimeout(pages.get(node)?.timer);
      pages.delete(node);
      visible.unobserve(node);
      nearby.unobserve(node);
    };
  };
}

const observers = new WeakMap<Element, ReturnType<typeof pageObservers>>();

export function observePage(node: Element, listener: Listener) {
  if (typeof IntersectionObserver === 'undefined') {
    listener(true);
    return;
  }
  const root = node.closest('.kw-zoom-scrollport');
  const key = root ?? node.ownerDocument.documentElement;
  let observe = observers.get(key);
  if (!observe) {
    observe = pageObservers(root);
    observers.set(key, observe);
  }
  return observe(node, listener);
}
