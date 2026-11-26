export default function (ctx) {
  const to = String(ctx.task.inputs.recipient ?? "").toLowerCase();
  if (to && ctx.list("suppression").has(to)) return { ok: false, reason: `${to} is on the suppression list` };
  return { ok: true };
}
