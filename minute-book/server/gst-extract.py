"""Local-only GST source extraction. Source values are evidence, never instructions."""
import csv
import codecs
import hashlib
import io
import json
import logging
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import warnings
import xml.etree.ElementTree as ET
import zipfile

logging.disable(logging.CRITICAL)
warnings.filterwarnings('ignore')

MIMES = {'pdf': 'application/pdf', 'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
         'txt': 'text/plain', 'csv': 'text/csv', 'qif': 'application/x-qif', 'png': 'image/png',
         'jpg': 'image/jpeg', 'jpeg': 'image/jpeg', 'zip': 'application/zip'}
KINDS = {'txt': 'text', 'csv': 'csv', 'qif': 'qif', 'xlsx': 'spreadsheet', 'zip': 'archive',
         'pdf': 'pdf', 'png': 'image', 'jpg': 'image', 'jpeg': 'image'}
NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
TOP_BYTES = 96 * 1024 * 1024
MEMBER_BYTES = 32 * 1024 * 1024
EXPANDED_BYTES = 512 * 1024 * 1024
MAX_MEMBERS = 2000
MAX_PAGES = 100
MAX_ROWS = 10000
MAX_CELLS = 100000
TEXT_BYTES = 256 * 1024
JSON_BYTES = 32 * 1024 * 1024
MAX_PIXELS = 25_000_000
OCR_MAX_PIXELS = 8_000_000
MAX_SIDE = 12000
OUTPUT_BUDGET = None
WIRE_BYTES = 0


class LimitError(Exception):
    pass


def json_size(value, remaining):
    if remaining < 0:
        raise LimitError()
    if isinstance(value, str):
        size = 2
        for start in range(0, len(value), 4096):
            size += len(json.dumps(value[start:start + 4096], ensure_ascii=True)) - 2
            if size > remaining:
                raise LimitError()
    elif isinstance(value, (list, dict)):
        size = 2
        entries = value.items() if isinstance(value, dict) else enumerate(value)
        for index, (key, item) in enumerate(entries):
            size += int(index > 0)
            if isinstance(value, dict):
                size += json_size(key, remaining - size) + 1
            size += json_size(item, remaining - size)
    else:
        size = len(json.dumps(value, ensure_ascii=True))
    if size > remaining:
        raise LimitError()
    return size


class OutputBudget:
    def __init__(self, limit):
        self.limit = limit
        self.used = 1024  # Reserve result framing and separators before retaining evidence.

    def retain(self, value):
        self.used += json_size(value, self.limit - self.used - 1) + 1


def retain(value):
    if OUTPUT_BUDGET is not None:
        OUTPUT_BUDGET.retain(value)


def warn(doc, message):
    if message not in doc['warnings']:
        retain(message)
        doc['warnings'].append(message)


def sanitize_text(text, doc):
    if '\x00' in text:
        warn(doc, 'Unsupported NUL character replaced with visible U+FFFD (�); review original source.')
        return text.replace('\x00', '�')
    return text


def set_text(doc, text):
    text = limited_text(text, doc)
    retain(text)
    doc['text'] = text


def append_table(doc, name, rows):
    retain({'name': name, 'rows': []})
    doc['tables'].append({'name': name, 'rows': rows})


def limited_text(text, doc):
    text = sanitize_text(text, doc)
    raw = text.encode('utf-8')
    if len(raw) > TEXT_BYTES:
        warn(doc, 'Text limit reached; extraction truncated and requires review.')
        return raw[:TEXT_BYTES].decode('utf-8', errors='ignore')
    return text


def safe_relative(value):
    return (isinstance(value, str) and 0 < len(value) <= 2048 and '\x00' not in value
            and '\\' not in value and not value.startswith('/') and not re.match(r'^[A-Za-z]:', value)
            and all(part not in ('', '.', '..') for part in value.split('/')))


def validated_members(archive):
    members = archive.infolist()
    if len(members) > MAX_MEMBERS:
        raise LimitError()
    total, names = 0, set()
    for member in members:
        name = member.filename.rstrip('/') if member.is_dir() else member.filename
        mode = member.external_attr >> 16
        if (member.orig_filename != member.filename or not safe_relative(name) or name in names or stat.S_ISLNK(mode)
                or (stat.S_IFMT(mode) and not (stat.S_ISREG(mode) or stat.S_ISDIR(mode)))
                or member.flag_bits & 1 or member.file_size > MEMBER_BYTES):
            raise LimitError()
        names.add(name)
        total += member.file_size
        if total > EXPANDED_BYTES:
            raise LimitError()
    return members


def read_member(archive, member, context):
    with archive.open(member) as stream:
        chunks, size = [], 0
        while True:
            chunk = stream.read(65536)
            if not chunk:
                break
            size += len(chunk)
            context['expanded'] += len(chunk)
            if size > MEMBER_BYTES or context['expanded'] > EXPANDED_BYTES:
                raise LimitError()
            chunks.append(chunk)
        return b''.join(chunks)


def append_row(rows, number, values, doc, context, formulas=None):
    if len(rows) >= MAX_ROWS:
        warn(doc, 'Table row limit reached; extraction is partial and requires review.')
        return False
    if context['cells'] + len(values) > MAX_CELLS:
        warn(doc, 'Table cell limit reached; extraction is partial and requires review.')
        return False
    values = [sanitize_text(value, doc) if isinstance(value, str) else value for value in values]
    candidate = row(number, values, formulas)
    retain(candidate)
    context['cells'] += len(values)
    rows.append(candidate)
    return True


def timeout_seconds():
    try:
        return min(120, max(0.05, float(os.environ.get('OPENTIN_GST_OCR_TIMEOUT_SECONDS', '30'))))
    except ValueError:
        return 30


def run_local(args, private_directory=None):
    environment = {**os.environ, **{key: '1' for key in ('OMP_THREAD_LIMIT', 'OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS',
                                                       'MKL_NUM_THREADS', 'VECLIB_MAXIMUM_THREADS', 'NUMEXPR_NUM_THREADS')}}
    environment.update(VIPS_CONCURRENCY='1', VIPS_DISC_THRESHOLD='1m', VIPS_BLOCK_UNTRUSTED='1')
    if private_directory is not None:
        environment['TMPDIR'] = str(private_directory)
    process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               env=environment, umask=0o077 if os.name == 'posix' else -1)
    try:
        output, _ = process.communicate(timeout=timeout_seconds())
        if process.returncode or len(output) > TEXT_BYTES * 4:
            raise ValueError()
        return output
    finally:
        if process.poll() is None:
            process.kill()
        process.wait()


def checked_native_file(path, directory, maximum):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or path.resolve().parent != Path(directory).resolve() or not 0 < info.st_size <= maximum:
        raise ValueError()
    os.chmod(path, 0o600, follow_symlinks=False)


def streamed_ocr_image(data, image_format, width, height, directory):
    from PIL import Image
    source = Path(directory) / ('ocr-source.png' if image_format == 'PNG' else 'ocr-source.jpg')
    native = Path(directory) / 'ocr-stream.tif'
    output = Path(directory) / 'ocr.png'
    for owned in (source, native, output):
        owned.unlink(missing_ok=True)
    with os.fdopen(os.open(source, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as target:
        if isinstance(data, bytes):
            target.write(data)
        else:
            with Path(data).open('rb') as original:
                shutil.copyfileobj(original, target)
    vips = os.environ.get('OPENTIN_GST_VIPS') or shutil.which('vips') or 'vips'
    thumbnail = os.environ.get('OPENTIN_GST_VIPSTHUMBNAIL') or shutil.which('vipsthumbnail') or 'vipsthumbnail'
    limits = ['--vips-cache-max=0', '--vips-cache-max-memory=4194304', '--vips-cache-max-files=0',
              '--vips-concurrency=1', '--vips-disc-threshold=1m']
    # Bind the source loader; generated tiled TIFF keeps the untrusted-operation blocker enabled in both stages.
    run_local([vips, 'pngload' if image_format == 'PNG' else 'jpegload', str(source),
               str(native) + '[compression=none,tile,tile-width=128,tile-height=128,strip]',
               '--access=sequential', '--fail-on=warning', *limits], private_directory=directory)
    padded_width, padded_height = (width + 127) // 128 * 128, (height + 127) // 128 * 128
    checked_native_file(native, directory, padded_width * padded_height * 8 + 1024 * 1024)
    ratio = (OCR_MAX_PIXELS / (width * height)) ** 0.5
    target_width, target_height = max(1, int(width * ratio)), max(1, int(height * ratio))
    run_local([thumbnail, str(native), '--size', f'{target_width}x{target_height}>', '--no-rotate',
               '--output', str(output) + '[strip]', *limits], private_directory=directory)
    checked_native_file(output, directory, MEMBER_BYTES)
    with Image.open(output) as prepared:
        if (prepared.format != 'PNG' or prepared.mode not in ('1', 'L', 'LA', 'RGB', 'RGBA', 'I', 'I;16')
                or prepared.width > target_width or prepared.height > target_height
                or prepared.width * prepared.height > OCR_MAX_PIXELS
                or getattr(prepared, 'is_animated', False) or prepared.get_format_mimetype() != 'image/png'):
            raise ValueError()
        prepared.verify()
    return output


def ocr_image(data, doc, directory, expected_format=None):
    from PIL import Image
    try:
        source_path = None
        if isinstance(data, bytes):
            size, prefix, ending = len(data), data[:32], data[-2:]
            source = io.BytesIO(data)
        else:
            source_path = Path(data)
            info = source_path.lstat()
            if not stat.S_ISREG(info.st_mode) or source_path.resolve().parent != Path(directory).resolve():
                raise ValueError()
            size = info.st_size
            with source_path.open('rb') as stream:
                prefix = stream.read(32)
                stream.seek(max(0, size - 2))
                ending = stream.read(2)
            source = source_path
        if size > MEMBER_BYTES:
            warn(doc, 'Image byte limit exceeded; OCR unavailable and requires review.')
            return ''
        image = Image.open(source)
        converted = None
        try:
            if image.format not in ('PNG', 'JPEG'):
                warn(doc, 'Unsupported actual image format; OCR unavailable and requires review.')
                return ''
            if max(image.size) > MAX_SIDE or image.width * image.height > MAX_PIXELS:
                warn(doc, 'Image dimension limit exceeded; OCR unavailable and requires review.')
                return ''
            resize_for_ocr = image.width * image.height > OCR_MAX_PIXELS
            if resize_for_ocr and (image.info.get('progressive') or image.info.get('progression')
                                   or image.info.get('interlace') or (image.format == 'PNG' and len(prefix) > 28 and prefix[28])
                                   or image.get_format_mimetype() == 'image/apng' or getattr(image, 'is_animated', False)):
                warn(doc, 'Large progressive, interlaced or animated image: bounded OCR not attempted; source requires review.')
                return ''
            frames = getattr(image, 'n_frames', 1)
            animated = frames != 1 or getattr(image, 'is_animated', False) or image.get_format_mimetype() == 'image/apng'
            if frames > 1:
                warn(doc, 'Multiple image frames; OCR is partial and requires review.')
            elif animated:
                warn(doc, 'Animated image metadata; OCR is partial and requires review.')
            matching_format = expected_format is None or expected_format == image.format
            if not matching_format:
                warn(doc, 'Image extension and actual format differ; sanitized OCR conversion used and requires review.')
            if image.format == 'JPEG' and ending != b'\xff\xd9':
                warn(doc, 'JPEG trailing bytes or missing final end marker; strict sanitized OCR conversion requires review.')
            safe_jpeg = image.format == 'JPEG' and image.mode in ('RGB', 'L') and ending == b'\xff\xd9'
            png_depth = prefix[24] if len(prefix) > 24 else 0
            safe_png = (image.format == 'PNG' and 'transparency' not in image.info
                        and ((image.mode in ('RGB', 'L') and png_depth == 8) or (image.mode == '1' and png_depth == 1)))
            safe_original = not animated and matching_format and (safe_jpeg or safe_png)
            if safe_original and not resize_for_ocr:
                image.verify()
                input_path = source_path or Path(directory) / ('ocr-original.jpg' if safe_jpeg else 'ocr-original.png')
                if source_path is None:
                    input_path.write_bytes(data)
            else:
                if resize_for_ocr:
                    width, height, image_format = image.width, image.height, image.format
                    image.verify()
                    image.close()
                    input_path = streamed_ocr_image(data, image_format, width, height, directory)
                    image = Image.open(input_path)
                    warn(doc, 'Large image resampled for bounded local OCR; review recognized text against retained original source.')
                if resize_for_ocr and image.mode == 'RGB':
                    image.verify()
                else:
                    image.load()
                    input_path = Path(directory) / ('ocr-rgb.png' if resize_for_ocr else 'ocr.png')
                    prepared = image
                    if image.mode != 'RGB':
                        converted = image.convert('RGB')
                        prepared = converted
                    with os.fdopen(os.open(input_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_NOFOLLOW', 0), 0o600), 'wb') as output:
                        prepared.save(output, format='PNG')
        finally:
            if converted is not None:
                converted.close()
            image.close()
        executable = os.environ.get('OPENTIN_GST_TESSERACT') or shutil.which('tesseract') or '/opt/homebrew/bin/tesseract'
        output = run_local([executable, str(input_path), 'stdout', '-l', 'eng'])
        warn(doc, 'Local OCR used; review recognized text against original source.')
        text = output.decode('utf-8', errors='replace').strip()
        if not text:
            warn(doc, 'OCR recognized no text; extraction is incomplete and requires review.')
        return text
    except subprocess.TimeoutExpired:
        warn(doc, 'OCR timed out; extraction is incomplete and requires review.')
    except Exception:
        warn(doc, 'OCR failed or image is corrupt; extraction requires review.')
    return ''


def pdf_pages(data, doc, directory):
    from pypdf import PdfReader
    reader = PdfReader(io.BytesIO(data), strict=False)
    if reader.is_encrypted:
        warn(doc, 'Encrypted PDF cannot be extracted; review original source.')
        return
    doc['pages'] = []
    retain({'pages': []})
    if len(reader.pages) > MAX_PAGES:
        warn(doc, 'PDF page limit reached; extraction is partial and requires review.')
    input_path = Path(directory) / 'document.pdf'
    input_path.write_bytes(data)
    texts, retained = [], 0
    for number, page in enumerate(reader.pages, 1):
        if number > MAX_PAGES:
            break
        page_doc = {'warnings': []}
        text, method = '', 'none'
        try:
            text = page.extract_text() or ''
            if text.strip():
                method = 'text'
                resources = page.get('/Resources', {})
                contents = page.get_contents()
                inline_images = contents is not None and any(operator == b'INLINE IMAGE' for _, operator in contents.operations)
                # XObjects can contain nested image forms, so mixed content stays a review issue.
                if resources.get('/XObject') or inline_images:
                    warn(page_doc, 'Mixed text and image content; extraction may be partial and requires review.')
            else:
                resources = page.get('/Resources', {})
                if not resources.get('/XObject') and not page.get('/Contents'):
                    warn(page_doc, 'Blank PDF page; review original source.')
                else:
                    executable = os.environ.get('OPENTIN_GST_PDFTOPPM') or shutil.which('pdftoppm') or 'pdftoppm'
                    prefix = str(Path(directory) / 'page')
                    run_local([executable, '-f', str(number), '-l', str(number), '-singlefile', '-scale-to', '2400', '-png', str(input_path), prefix])
                    image_path = Path(prefix + '.png')
                    if image_path.stat().st_size > MEMBER_BYTES:
                        raise LimitError()
                    text = ocr_image(image_path, page_doc, directory, expected_format='PNG')
                    if text:
                        method = 'ocr'
        except LimitError:
            raise
        except subprocess.TimeoutExpired:
            warn(page_doc, 'PDF rendering timed out; page extraction is incomplete and requires review.')
        except Exception:
            warn(page_doc, 'PDF page extraction failed; extraction is incomplete and requires review.')
        text = sanitize_text(text, page_doc)
        raw = text.encode('utf-8')
        if retained + len(raw) > TEXT_BYTES:
            text = raw[:max(0, TEXT_BYTES - retained)].decode('utf-8', errors='ignore')
            warn(page_doc, 'Text limit reached; page extraction truncated and requires review.')
        retained += len(text.encode('utf-8'))
        page_result = {'number': number, 'text': text, 'method': method, 'warnings': page_doc['warnings']}
        retain(page_result)
        doc['pages'].append(page_result)
        texts.append(text)
        for message in page_doc['warnings']:
            warn(doc, message)
        emit({'type': 'progress', 'pages': number})
    set_text(doc, '\n\n'.join(texts))


def emit(event):
    global WIRE_BYTES
    if event['type'] == 'progress':
        retain(event)
    for chunk in json.JSONEncoder(ensure_ascii=True, separators=(',', ':')).iterencode(event):
        if WIRE_BYTES + len(chunk) + 1 > JSON_BYTES:
            raise LimitError()
        sys.stdout.write(chunk)
        WIRE_BYTES += len(chunk)
    sys.stdout.write('\n')
    WIRE_BYTES += 1
    sys.stdout.flush()


def text_encoding(source, doc):
    prefix = source.read(3)
    encoding = 'utf-16' if prefix.startswith((b'\xff\xfe', b'\xfe\xff')) else 'utf-8-sig'
    if encoding == 'utf-16':
        warn(doc, 'UTF-16 encoding detected; review decoded text.')

    def validate(selected, errors='strict'):
        source.seek(0)
        decoder = codecs.getincrementaldecoder(selected)(errors=errors)
        while True:
            chunk = source.read(65536)
            text = decoder.decode(chunk, final=not chunk)
            if '\x00' in text:
                sanitize_text(text, doc)
            if not chunk:
                break

    try:
        validate(encoding)
    except UnicodeError:
        warn(doc, 'Encoding fallback used; review decoded text.')
        encoding = 'cp1252'
        validate(encoding, errors='replace')
    source.seek(0)
    return encoding


def text_preview(reader, doc):
    parts, size = [], 0
    while True:
        text = reader.read(8192)
        if not text:
            break
        text = sanitize_text(text, doc)
        raw = text.encode('utf-8')
        if size + len(raw) > TEXT_BYTES:
            parts.append(raw[:TEXT_BYTES - size].decode('utf-8', errors='ignore'))
            warn(doc, 'Text limit reached; extraction truncated and requires review.')
            break
        parts.append(text)
        size += len(raw)
    return ''.join(parts)


def line_piece(parts, size, text):
    size += json_size(text, JSON_BYTES - size + 2) - 2
    available = OUTPUT_BUDGET.limit - OUTPUT_BUDGET.used if OUTPUT_BUDGET is not None else JSON_BYTES
    if size > available:
        raise LimitError()
    parts.append(text)
    return size


def source_lines(reader, all_breaks=False):
    pattern = r'\r\n|[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]' if all_breaks else r'\r\n|[\r\n]'
    parts, size, tail = [], 2, ''
    while True:
        chunk = reader.read(8192)
        final = not chunk
        if final and not tail:
            break
        chunk, tail = tail + chunk, ''
        if not final and chunk.endswith('\r'):
            chunk, tail = chunk[:-1], '\r'
        start = 0
        for match in re.finditer(pattern, chunk):
            end = match.start() if all_breaks else match.end()
            size = line_piece(parts, size, chunk[start:end])
            yield ''.join(parts)
            parts, size = [], 2
            start = match.end()
        if chunk[start:]:
            size = line_piece(parts, size, chunk[start:])
        if final:
            break
    if parts:
        yield ''.join(parts)


def text_tables(source, extension, doc, context):
    encoding = text_encoding(source, doc)
    reader = io.TextIOWrapper(source, encoding=encoding, errors='replace' if encoding == 'cp1252' else 'strict', newline='')
    try:
        set_text(doc, text_preview(reader, doc))
        if extension == 'csv':
            reader.seek(0)
            sample = reader.read(8192)
            try:
                dialect = csv.Sniffer().sniff(sample, delimiters=',;\t|')
            except csv.Error:
                dialect = csv.excel
                warn(doc, 'CSV delimiter could not be detected; review rows.')
            if dialect.delimiter != ',':
                warn(doc, 'Non-comma delimiter detected; review rows.')
            reader.seek(0)
            parsed = csv.reader(source_lines(reader), dialect, strict=True)
            rows, previous = [], 0
            for values in parsed:
                if not append_row(rows, previous + 1, values, doc, context):
                    break
                previous = parsed.line_num
            append_table(doc, 'CSV', rows)
        elif extension == 'qif':
            reader.seek(0)
            rows = []
            for number, line in enumerate(source_lines(reader, all_breaks=True), 1):
                if not append_row(rows, number, [line[:1], line[1:]], doc, context):
                    break
            append_table(doc, 'QIF lines', rows)
            warn(doc, 'QIF date ordering requires review; raw dates and split lines retained.')
    finally:
        reader.detach()


def row(number, values, formulas=None):
    return {'number': number, 'values': values, 'formulas': formulas or []}


def displayed_string(node):
    parts = []
    for child in node:
        if child.tag == NS + 't':
            parts.append(child.text or '')
        elif child.tag == NS + 'r':
            parts.extend(part.text or '' for part in child.findall(NS + 't'))
    return ''.join(parts)


def sheet_tables(data, doc, context):
    import openpyxl
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        members = validated_members(archive)
        # zipfile bounds reads to declared lengths; reserve all workbook XML before openpyxl reads it.
        context['expanded'] += sum(member.file_size for member in members)
        if context['expanded'] > EXPANDED_BYTES:
            raise LimitError()
    book = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            strings = []
            if 'xl/sharedStrings.xml' in archive.namelist():
                root = ET.fromstring(archive.read('xl/sharedStrings.xml'))
                strings = [displayed_string(node) for node in root.findall(NS + 'si')]
            for sheet in book.worksheets:
                rows = []
                with archive.open(sheet._worksheet_path) as stream:
                    for _, node in ET.iterparse(stream, events=('end',)):
                        if node.tag != NS + 'row':
                            continue
                        values, formulas = [], []
                        for cell in node.findall(NS + 'c'):
                            letters = ''.join(char for char in cell.get('r', '') if char.isalpha())
                            index = 0
                            for char in letters.upper():
                                index = index * 26 + ord(char) - 64
                            index = index - 1 if index else len(values)
                            if index >= MAX_CELLS - context['cells']:
                                warn(doc, 'Table cell limit reached; extraction is partial and requires review.')
                                break
                            values.extend([None] * (index + 1 - len(values)))
                            value_node = cell.find(NS + 'v')
                            value = value_node.text if value_node is not None else None
                            kind = cell.get('t')
                            if kind == 'inlineStr':
                                value = displayed_string(cell.find(NS + 'is'))
                            elif kind == 's' and value is not None:
                                value = strings[int(value)]
                            if cell.find(NS + 'f') is not None:
                                formulas.append(index)
                                if value is None:
                                    warn(doc, 'Formula cache missing; review source workbook.')
                            values[index] = value
                        if not append_row(rows, int(node.get('r', len(rows) + 1)), values, doc, context, formulas):
                            break
                        node.clear()
                append_table(doc, sheet.title, rows)
    finally:
        book.close()


def source_metadata(source):
    digest, size = hashlib.sha256(), 0
    while True:
        chunk = source.read(1024 * 1024)
        if not chunk:
            break
        size += len(chunk)
        if size > TOP_BYTES:
            raise LimitError()
        digest.update(chunk)
    source.seek(0)
    return size, digest.hexdigest()


def extract_bytes(data, name, relative_path, documents, context, directory, parent=None, depth=0):
    if len(documents) >= MAX_MEMBERS:
        raise LimitError()
    extension = Path(name).suffix.lower().lstrip('.')
    if isinstance(data, bytes):
        size, digest = len(data), hashlib.sha256(data).hexdigest()
        source = io.BytesIO(data)
    else:
        source = data
        size, digest = source_metadata(source)
    doc = {'path': relative_path, 'name': name, 'mime': MIMES.get(extension, 'application/octet-stream'),
           'size': size, 'digest': digest, 'kind': KINDS.get(extension, 'unsupported'),
           'text': '', 'tables': [], 'warnings': []}
    if parent is not None:
        doc['parentPath'] = parent
    retain(doc)
    documents.append(doc)
    emit({'type': 'progress', 'documents': len(documents)})
    try:
        if extension in ('txt', 'csv', 'qif'):
            text_tables(source, extension, doc, context)
        elif extension == 'xlsx':
            sheet_tables(source.read(), doc, context)
        elif extension == 'zip':
            if depth > 2:
                raise LimitError()
            with zipfile.ZipFile(source) as archive:
                members = validated_members(archive)
                context['members'] += len(members)
                if context['members'] > MAX_MEMBERS or context['expanded'] + sum(member.file_size for member in members) > EXPANDED_BYTES:
                    raise LimitError()
                for member in members:
                    if member.is_dir():
                        continue
                    try:
                        child_data = read_member(archive, member, context)
                    except LimitError:
                        raise
                    except Exception:
                        if len(documents) >= MAX_MEMBERS:
                            raise LimitError()
                        failed_doc = {'path': relative_path + '/' + member.filename, 'name': PurePosixPath(member.filename).name,
                                      'mime': 'application/octet-stream', 'size': member.file_size, 'digest': None,
                                      'kind': 'unsupported', 'text': '', 'tables': [], 'parentPath': relative_path,
                                      'warnings': ['Archive member extraction failed; unreadable source requires review.']}
                        retain(failed_doc)
                        documents.append(failed_doc)
                        continue
                    child_context = {**context, 'cells': 0}
                    extract_bytes(child_data, PurePosixPath(member.filename).name,
                                  relative_path + '/' + member.filename, documents, child_context, directory, relative_path, depth + 1)
                    context.update({key: child_context[key] for key in ('members', 'expanded')})
        elif extension == 'pdf':
            pdf_pages(source.read(), doc, directory)
        elif extension in ('png', 'jpg', 'jpeg'):
            if size > MEMBER_BYTES:
                warn(doc, 'Image byte limit exceeded; OCR unavailable and requires review.')
            else:
                set_text(doc, ocr_image(source.read(), doc, directory, expected_format='PNG' if extension == 'png' else 'JPEG'))
        else:
            warn(doc, 'Unsupported file type; review original source.')
    except LimitError:
        raise
    except Exception:
        warn(doc, 'Extraction failed or source is corrupt; review original source.')
    return doc


def main():
    global OUTPUT_BUDGET, WIRE_BYTES
    os.umask(0o077)
    OUTPUT_BUDGET = OutputBudget(JSON_BYTES)
    WIRE_BYTES = 0
    try:
        request = json.loads(sys.stdin.buffer.read(16385))
        if not isinstance(request, dict) or not safe_relative(request.get('relativePath')) or not safe_relative(request.get('name')) or '/' in request['name']:
            raise ValueError()
        documents = []
        with open(os.open(request['path'], os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)), 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > TOP_BYTES:
                raise LimitError()
            scratch_root = request.get('scratchRoot')
            if scratch_root is not None:
                scratch_info = os.lstat(scratch_root)
                # Windows has no owner uid or permission bits (ACLs instead); there only the directory type is checked.
                if not stat.S_ISDIR(scratch_info.st_mode) or (hasattr(os, 'getuid') and (scratch_info.st_uid != os.getuid() or scratch_info.st_mode & 0o077)):
                    raise ValueError()
            with tempfile.TemporaryDirectory(prefix='gst-extract-', dir=scratch_root) as directory:
                context = {'expanded': 0, 'members': 0, 'cells': 0}
                extract_bytes(stream, request['name'], request['relativePath'], documents, context, directory)
        emit({'type': 'result', 'result': {'documents': documents}})
    except Exception:
        try:
            emit({'type': 'error', 'message': 'GST document extraction failed.'})
        except LimitError:
            pass
        return 1
    return 0


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    try:
        import resource
        resource.setrlimit(resource.RLIMIT_CPU, (120, 120))
        if sys.platform.startswith('linux'):
            resource.setrlimit(resource.RLIMIT_AS, (1024 * 1024 * 1024, 1024 * 1024 * 1024))
    except (ImportError, ValueError, OSError):
        pass
    sys.exit(main())
