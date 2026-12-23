// A worker that allocates until it crosses its heap limit.
const retained = []
for (;;) retained.push(new Array(100_000).fill(retained.length))
