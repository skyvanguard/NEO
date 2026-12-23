// A worker that dies of an uncaught error whose message runs to kilobytes.
throw new Error('x'.repeat(5_000))
