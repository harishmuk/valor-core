export default (d) => ({ pass: !String(d?.body ?? "").includes("!"), reasons: ["no exclamation marks"] });
