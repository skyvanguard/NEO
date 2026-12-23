// A worker stuck in synchronous JavaScript, the way a parse of a hostile page is: only
// terminating the thread ends it.
for (;;) {
  // Never yields to the event loop.
}
