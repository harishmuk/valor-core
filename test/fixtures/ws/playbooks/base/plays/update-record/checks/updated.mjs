export default (_d, ctx) => ({ pass: ctx.read_back?.[0]?.status === "updated", reasons: ["item is not updated in the owning system"] });
