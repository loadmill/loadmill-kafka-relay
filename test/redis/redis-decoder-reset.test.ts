import RESP2Decoder from '@redis/client/dist/lib/client/RESP2/decoder';

// When the Redis socket closes, the client reconnects and calls RESP2Decoder.reset() before it reads
// from the new connection. The stock reset() in @redis/client 1.5.17 keeps the state of a reply that
// was cut off in the middle: an open array, a partly read integer or a bulk string length. The decoder
// then misreads what arrives on the new connection, and the commands waiting for those replies never
// settle. patches/@redis+client+1.5.17.patch makes reset() clear that state too.
// These tests fail without the patch.

const repliesOnNewConnection = ['+OK\r\n', '*2\r\n$1\r\nx\r\n:7\r\n', ':5\r\n', '$3\r\nabc\r\n'];
const expectedReplies = ['OK', ['x', 7], 5, 'abc'];

describe('Redis reply decoder after a reconnect', () => {
  it.each([
    ['between two replies', ''],
    ['after some items of an array', '*3\r\n$1\r\na\r\n'],
    ['after the header of an array', '*3\r\n'],
    ['in the middle of an array item', '*2\r\n$5\r\nab'],
    ['inside a nested array', '*2\r\n*2\r\n:1\r\n'],
    ['in the middle of a bulk string', '$10\r\nabc'],
    ['in the middle of a bulk string length', '$1'],
    ['in the middle of an integer', ':12'],
    ['after the sign of a negative integer', ':-'],
  ])('decodes the replies on the new connection when the old one closed %s', (_closedAt, partialReply) => {
    const replies: unknown[] = [];
    const decoder = new RESP2Decoder({
      onReply: (reply) => replies.push(reply),
      returnStringsAsBuffers: () => false,
    });

    decoder.write(Buffer.from(partialReply));
    decoder.reset();
    for (const chunk of repliesOnNewConnection) {
      decoder.write(Buffer.from(chunk));
    }

    expect(replies).toEqual(expectedReplies);
  });
});
