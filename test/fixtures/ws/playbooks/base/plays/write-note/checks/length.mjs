export default function (d) {
  const ok = typeof d?.body === "string" && d.body.length >= 20;
  return { pass: ok, reasons: ok ? [] : ["body must be at least 20 characters"] };
}
