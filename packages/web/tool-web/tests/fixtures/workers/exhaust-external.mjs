// A worker that holds 64 MiB of typed arrays, which its heap limit does not count, and never replies.
const retained = []
for (let held = 0; held < 8; held += 1) retained.push(new Uint8Array(8 * 1024 * 1024).fill(1))
for (;;) { /* busy, so only an interrupt can read its memory */ }
