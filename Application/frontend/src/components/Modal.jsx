import { useEffect } from 'react';

// Centred dialog over a dimmed page. Esc or a click outside calls onClose (if given).
export default function Modal({ onClose, width = 580, className = '', children }) {
  useEffect(() => {
    if (!onClose) return undefined;
    const onKey = (e) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="overlay" onMouseDown={(e) => onClose && e.target === e.currentTarget && onClose()}>
      <div className={`modal ${className}`} style={{ width }} role="dialog" aria-modal="true">
        {children}
      </div>
    </div>
  );
}
