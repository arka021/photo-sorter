// Small helpers shared by every controller: HTTP errors, the async wrapper, number parsing.


export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    const offline = ['ECONNREFUSED', 'ETIMEDOUT', '57P03', '3D000', '28P01'].includes(e.code);
    res.status(offline ? 503 : 500).json({ error: offline ? `Database unavailable: ${e.message}` : e.message });
  }
};

export const int = (v) => (v === undefined || v === '' || v === null ? null : Number.parseInt(v, 10));

export const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
