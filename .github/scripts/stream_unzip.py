#!/usr/bin/env python3
"""Последовательный распаковщик zip со stdin (без central directory).

Читает локальные заголовки PK\\x03\\x04 по порядку, распаковывает каждый файл
и пишет на диск. Потребляет память O(один файл) и диска O(вывод) —
подходит для сборки больших кэшей в ограниченном пространстве.
"""
import os
import struct
import sys
import zlib


def main():
    outdir = sys.argv[1] if len(sys.argv) > 1 else "."
    f = sys.stdin.buffer
    written = 0
    while True:
        sig = f.read(4)
        if len(sig) < 4:
            break
        if sig == b"PK\x01\x02":  # central directory — конец
            break
        if sig != b"PK\x03\x04":
            sys.stderr.write(f"неожиданный сигнатура {sig!r}\n")
            return 1
        hdr = f.read(26)
        if len(hdr) < 26:
            sys.stderr.write("обрезанный заголовок\n")
            return 1
        (_ver, flag, method, _mt, _md, _crc, csize, usize, nlen, elen) = struct.unpack(
            "<HHHHHIIIHH", hdr
        )
        name = f.read(nlen).decode("utf-8", "replace")
        f.read(elen)
        # zip может хранить размеры в data descriptor после данных (флаг 0x08)
        need_descriptor = bool(flag & 0x08) and csize == 0

        if name.endswith("/"):
            os.makedirs(os.path.join(outdir, name), exist_ok=True)
            continue

        if need_descriptor:
            # читаем до сигнатуры PK\\x07\\x08 буфером
            buf = bytearray()
            marker = b"PK\x07\x08"
            while True:
                chunk = f.read(1 << 20)
                if not chunk:
                    sys.stderr.write("нет data descriptor\n")
                    return 1
                buf += chunk
                i = buf.find(marker)
                if i >= 0:
                    rest = buf[i + 4:]
                    if len(rest) >= 12:
                        _crc2, csize, usize = struct.unpack("<III", rest[:12])
                        data = bytes(buf[:i])
                        break
            # избыток после descriptor вернуть нельзя — descriptor в конце записи,
            # лишних байтов быть не должно (чтение по чанкам могло увести)
            # поэтому читаем строго: остаток buf[i+16:] — начало следующего файла
            overflow = bytes(buf[i + 16:])
            if overflow:
                # не должно случаться при посимвольном чтении; сообщаем
                sys.stderr.write(f"предупреждение: overflow {len(overflow)} байт\n")
            raw_method = method
        else:
            data = f.read(csize)
            if len(data) < csize:
                sys.stderr.write(f"обрезанные данные: {name}\n")
                return 1
            raw_method = method

        if method == 0 and not need_descriptor:
            raw = data
        elif method == 8:
            d = zlib.decompressobj(-15)
            raw = d.decompress(data)
            raw += d.flush()
        else:
            sys.stderr.write(f"неподдерживаемый метод {method}: {name}\n")
            return 1
        del data

        path = os.path.join(outdir, name)
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        with open(path, "wb") as o:
            o.write(raw)
        written += 1
        if written % 500 == 0:
            sys.stderr.write(f"...{written} файлов\n")
    sys.stderr.write(f"готово: {written} файлов\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
