import { useEffect, useRef } from 'react';
import { previewUrl } from '../api.js';
import Icon from './Icon.jsx';

// A round crop around a face. bbox = [x, y, w, h] in the 512 px preview's pixels.
// Without a face it shows a placeholder silhouette.
export default function FaceCrop({ photoId, bbox, size = 72, title }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!photoId || !bbox) return;
    const img = new Image();
    img.onload = () => {
      const [x, y, w, h] = bbox;
      const side = Math.min(Math.max(w, h) * 1.5, img.naturalWidth, img.naturalHeight);
      const sx = Math.max(0, Math.min(img.naturalWidth - side, x + w / 2 - side / 2));
      const sy = Math.max(0, Math.min(img.naturalHeight - side, y + h / 2 - side / 2));
      const px = size * 2; // sharp on high-DPI screens
      ref.current?.getContext('2d').drawImage(img, sx, sy, side, side, 0, 0, px, px);
    };
    img.src = previewUrl(photoId);
  }, [photoId, bbox?.join(','), size]);

  if (!photoId || !bbox) {
    return <span className="face face-empty" style={{ width: size, height: size }} title={title}><Icon name="user" size={size * 0.45} /></span>;
  }
  return <canvas ref={ref} className="face" width={size * 2} height={size * 2} style={{ width: size, height: size }} title={title} />;
}
