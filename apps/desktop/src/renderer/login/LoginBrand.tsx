import { useEffect, useRef, type PointerEvent } from 'react';
import brandMark from '../../../assets/login-brand-mark.webp';
import mascotPoster from '../../../assets/login-mascot-poster.webp';

export function LoginWordmark() {
  return (
    <header className="login-wordmark">
      <img src={brandMark} alt="" width={180} height={119} draggable={false} />
      <span>客服话术浮窗</span>
    </header>
  );
}

export function LoginPoster() {
  const frame = useRef<number | null>(null);

  function cancelFollow() {
    if (frame.current === null) return;
    window.cancelAnimationFrame(frame.current);
    frame.current = null;
  }

  useEffect(() => cancelFollow, []);

  function followPointer({ pointerType, currentTarget, clientX, clientY }: PointerEvent<HTMLElement>) {
    if (pointerType !== 'mouse' || !window.matchMedia('(prefers-reduced-motion: no-preference)').matches) return;
    cancelFollow();
    frame.current = window.requestAnimationFrame(() => {
      frame.current = null;
      const bounds = currentTarget.getBoundingClientRect();
      const x = ((clientX - bounds.left) / bounds.width - 0.5) * 20;
      const y = ((clientY - bounds.top) / bounds.height - 0.5) * 14;
      currentTarget.style.setProperty('--login-pointer-x', `${x.toFixed(1)}px`);
      currentTarget.style.setProperty('--login-pointer-y', `${y.toFixed(1)}px`);
    });
  }

  function resetFollow({ currentTarget }: PointerEvent<HTMLElement>) {
    cancelFollow();
    currentTarget.style.removeProperty('--login-pointer-x');
    currentTarget.style.removeProperty('--login-pointer-y');
  }

  return (
    <aside className="login-hero" aria-hidden="true"
      onPointerMove={followPointer} onPointerLeave={resetFollow} onPointerCancel={resetFollow}>
      <div className="login-art-frame">
        <div className="login-poster">
          <img src={mascotPoster} alt="" width={450} height={526} draggable={false} />
        </div>
      </div>
    </aside>
  );
}
