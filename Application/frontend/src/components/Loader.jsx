// Shows loading / error, then renders children(data) once the request is done.
export default function Loader({ state, children }) {
  if (state.error) return <div className="empty">{state.error.message}</div>;
  if (!state.data) return <div className="empty">Loading…</div>;
  return children(state.data);
}
