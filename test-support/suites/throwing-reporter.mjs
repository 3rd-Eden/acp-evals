export default {
  log({ event }) {
    if (event.type === 'trial' && event.phase === 'started') throw new Error('reporter blew up');
  },
};
