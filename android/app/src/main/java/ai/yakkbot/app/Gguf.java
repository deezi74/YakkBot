package ai.yakkbot.app;

import java.io.BufferedInputStream;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * Reads one text value from a GGUF model file's header (for example its chat template), without
 * loading the model. GGUF: "GGUF", version, tensor count, key count, then key/value pairs, all
 * little-endian. Only the header is read; it ends long before the model's weights.
 */
final class Gguf {
    private Gguf() { }

    private static final int UINT8 = 0, INT8 = 1, UINT16 = 2, INT16 = 3, UINT32 = 4, INT32 = 5, FLOAT32 = 6, BOOL = 7,
            STRING = 8, ARRAY = 9, UINT64 = 10, INT64 = 11, FLOAT64 = 12;

    /** The text stored under this key, or null when the file has none (or is not a GGUF file). */
    static String string(File file, String wanted) throws IOException {
        try (DataInputStream in = new DataInputStream(new BufferedInputStream(new FileInputStream(file), 1 << 16))) {
            byte[] magic = new byte[4];
            in.readFully(magic);
            if (magic[0] != 'G' || magic[1] != 'G' || magic[2] != 'U' || magic[3] != 'F') return null;
            int version = i32(in);
            if (version < 2) return null;
            i64(in); // tensors
            long keys = i64(in);
            for (long k = 0; k < keys; k++) {
                String key = str(in, 1 << 16);
                int type = i32(in);
                if (key.equals(wanted)) return type == STRING ? str(in, 1 << 22) : null;
                skip(in, type);
            }
            return null;
        } catch (EOFException e) {
            return null;
        }
    }

    private static void skip(DataInputStream in, int type) throws IOException {
        switch (type) {
            case UINT8: case INT8: case BOOL: skipBytes(in, 1); break;
            case UINT16: case INT16: skipBytes(in, 2); break;
            case UINT32: case INT32: case FLOAT32: skipBytes(in, 4); break;
            case UINT64: case INT64: case FLOAT64: skipBytes(in, 8); break;
            case STRING: skipBytes(in, i64(in)); break;
            case ARRAY: {
                int inner = i32(in);
                long n = i64(in);
                int size = inner == UINT8 || inner == INT8 || inner == BOOL ? 1 : inner == UINT16 || inner == INT16 ? 2
                        : inner == UINT32 || inner == INT32 || inner == FLOAT32 ? 4 : inner == UINT64 || inner == INT64 || inner == FLOAT64 ? 8 : 0;
                if (size > 0) skipBytes(in, n * size);
                else for (long i = 0; i < n; i++) skip(in, inner);
                break;
            }
            default: throw new IOException("unknown GGUF value type " + type);
        }
    }

    private static void skipBytes(DataInputStream in, long n) throws IOException {
        if (n < 0) throw new IOException("bad GGUF length");
        while (n > 0) {
            long s = in.skip(n);
            if (s <= 0) { in.readByte(); s = 1; }
            n -= s;
        }
    }

    private static String str(DataInputStream in, int max) throws IOException {
        long n = i64(in);
        if (n < 0 || n > max) throw new IOException("GGUF text too long");
        byte[] b = new byte[(int) n];
        in.readFully(b);
        return new String(b, StandardCharsets.UTF_8);
    }

    private static int i32(DataInputStream in) throws IOException { return Integer.reverseBytes(in.readInt()); }
    private static long i64(DataInputStream in) throws IOException { return Long.reverseBytes(in.readLong()); }
}
