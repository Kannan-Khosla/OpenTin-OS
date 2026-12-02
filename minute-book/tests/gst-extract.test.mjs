import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm, access, chmod, readdir, truncate } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const bundledPython = '/Users/kannankhosla/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/bin/python3'
const python = process.env.OPENTIN_GST_PYTHON || (existsSync(bundledPython) ? bundledPython : 'python3')
const modulePath = new URL('../server/gst-extract.mjs', import.meta.url)
async function extract(input, options = {}) {
  let module
  try { module = await import(modulePath) } catch { assert.fail('Local GST extraction bridge must exist') }
  assert.equal(typeof module.extractGstDocuments, 'function')
  return module.extractGstDocuments(input, { python, ...options })
}
async function fixture(t, name, bytes) {
  const dir = await mkdtemp(path.join(tmpdir(), 'gst-synthetic-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'input')
  if (bytes !== undefined) await writeFile(file, bytes)
  return { path: file, name, relativePath: `invented/${name}`, dir }
}
function generate(file, source) {
  const result = spawnSync(python, ['-c', source, file], { encoding: 'utf8' })
  assert.equal(result.status, 0, 'Synthetic fixture generation succeeds')
}

test('text source stays inert, retains provenance and emits generic progress', async t => {
  const raw = '<script>fetch("https://invalid.example")</script>\n=1+2\nInvented receipt'
  const file = await fixture(t, 'notes.txt', raw)
  const progress = []
  const { documents: [doc] } = await extract(file, { onProgress: item => progress.push(item) })
  assert.equal(doc.text, raw)
  assert.equal(doc.path, 'invented/notes.txt')
  assert.equal(doc.name, 'notes.txt')
  assert.equal(doc.kind, 'text')
  assert.equal(doc.mime, 'text/plain')
  assert.equal(doc.size, Buffer.byteLength(raw))
  assert.equal(doc.digest, createHash('sha256').update(raw).digest('hex'))
  assert.deepEqual(doc.tables, [])
  assert.ok(progress.length)
  assert.ok(progress.every(item => !JSON.stringify(item).includes('Invented receipt')))
  assert.equal(doc.reviewed, undefined)
})

test('CSV preserves BOM, exact decimal strings, quoted rows and physical row numbers', async t => {
  const file = await fixture(t, 'ledger.csv', '\ufeffDate;Amount;Memo\r\n03/04/25;-0012.3400;"Line one\nLine two"\r\n2025-04-05;5.00;=SUM(A1)\r\n')
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.kind, 'csv')
  assert.deepEqual(doc.tables[0].rows, [
    { number: 1, values: ['Date', 'Amount', 'Memo'], formulas: [] },
    { number: 2, values: ['03/04/25', '-0012.3400', 'Line one\nLine two'], formulas: [] },
    { number: 4, values: ['2025-04-05', '5.00', '=SUM(A1)'], formulas: [] },
  ])
  assert.match(doc.warnings.join(' '), /delimiter.*review/i)
})

test('QIF retains signed amount, ambiguous date and every split line verbatim', async t => {
  const raw = '!Type:Bank\nD03/04/25\nT-1,234.50\nPInvented shop\nSOffice\nEFirst split\n$-1,000.00\nSFees\nESecond split\n$-234.50\n^\n'
  const file = await fixture(t, 'bank.qif', raw)
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.kind, 'qif')
  assert.equal(doc.text, raw)
  assert.deepEqual(doc.tables[0].rows[1], { number: 2, values: ['D', '03/04/25'], formulas: [] })
  assert.deepEqual(doc.tables[0].rows[2], { number: 3, values: ['T', '-1,234.50'], formulas: [] })
  assert.deepEqual(doc.tables[0].rows.filter(row => row.values[0] === '$').map(row => row.values[1]), ['-1,000.00', '-234.50'])
  assert.match(doc.warnings.join(' '), /date.*review/i)
})

const workbookSource = String.raw`
import sys,zipfile
with zipfile.ZipFile(sys.argv[1],'w') as z:
 z.writestr('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
 z.writestr('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
 z.writestr('xl/workbook.xml','<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Invented" sheetId="1" r:id="rId1"/></sheets></workbook>')
 z.writestr('xl/_rels/workbook.xml.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
 z.writestr('xl/worksheets/sheet1.xml','<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="3"><c r="A3" t="inlineStr"><is><t>03/04/25</t></is></c><c r="B3"><v>-0012.3400</v></c><c r="C3"><f>B3*2</f><v>-24.6800</v></c><c r="D3"><f>NOW()</f><v/></c><c r="F3" t="inlineStr"><is><t>=WEBSERVICE("https://invalid.example")</t></is></c></row></sheetData></worksheet>')
`
test('XLSX without dimensions preserves raw numbers, cached formula values and gaps', async t => {
  const file = await fixture(t, 'book.xlsx')
  generate(file.path, workbookSource)
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.kind, 'spreadsheet')
  assert.equal(doc.tables[0].name, 'Invented')
  assert.deepEqual(doc.tables[0].rows, [{ number: 3, values: ['03/04/25', '-0012.3400', '-24.6800', null, null, '=WEBSERVICE("https://invalid.example")'], formulas: [2, 3] }])
  assert.match(doc.warnings.join(' '), /formula.*cache.*missing/i)
})

test('ZIP accounts for its container and every supported or unsupported member', async t => {
  const file = await fixture(t, 'bundle.zip')
  generate(file.path, `import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z:\n z.writestr('nested/a.txt','Exact invented text')\n z.writestr('payload.html','<script>danger()</script>')\n z.writestr('program.py','raise Exception("never execute")')`)
  const { documents } = await extract(file)
  assert.deepEqual(documents.map(doc => doc.kind), ['archive', 'text', 'unsupported', 'unsupported'])
  assert.equal(documents[1].text, 'Exact invented text')
  assert.equal(documents[1].path, 'invented/bundle.zip/nested/a.txt')
  assert.equal(documents[1].parentPath, 'invented/bundle.zip')
  assert.match(documents[2].warnings.join(' '), /unsupported/i)
  assert.equal(documents[2].text, '')
})

const imageSource = String.raw`
from PIL import Image,ImageDraw,ImageFont
image=Image.new('RGB',(1200,300),'white')
ImageDraw.Draw(image).text((70,100),'SYNTHETIC 2468',fill='black',font=ImageFont.load_default(size=64))
`
test('image OCR runs locally and retains recognized invented text', async t => {
  const file = await fixture(t, 'scan.png')
  generate(file.path, imageSource + "\nimport sys\nimage.save(sys.argv[1],format='PNG')")
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.kind, 'image')
  assert.match(doc.text, /SYNTHETIC 2468/)
  assert.match(doc.warnings.join(' '), /OCR.*review/i)
})

test('PDF extracts each page and OCRs only scanned pages while flagging mixed content', async t => {
  const file = await fixture(t, 'pages.pdf')
  generate(file.path, imageSource + String.raw`
import sys
from reportlab.pdfgen import canvas
from reportlab.lib.utils import ImageReader
c=canvas.Canvas(sys.argv[1],pagesize=(600,300))
c.drawString(40,250,'NATIVE SYNTHETIC PAGE')
c.showPage()
c.drawImage(ImageReader(image),20,100,width=560,height=140)
c.showPage()
c.drawString(40,250,'MIXED SYNTHETIC PAGE')
c.drawImage(ImageReader(image),20,100,width=560,height=140)
c.save()
`)
  const { documents: [doc] } = await extract(file)
  assert.deepEqual(doc.pages.map(page => [page.number, page.method]), [[1, 'text'], [2, 'ocr'], [3, 'text']])
  assert.match(doc.pages[0].text, /NATIVE SYNTHETIC PAGE/)
  assert.match(doc.pages[1].text, /SYNTHETIC 2468/)
  assert.match(doc.pages[2].warnings.join(' '), /mixed.*partial/i)
  assert.match(doc.warnings.join(' '), /partial/i)
})

for (const [label, source] of [
  ['traversal', "z.writestr('../outside.txt','must never escape')"],
  ['absolute', "z.writestr('/absolute.txt','must never escape')"],
  ['Windows absolute', String.raw`z.writestr('C:\\absolute.txt','must never escape')`],
  ['duplicate names', "z.writestr('a.txt','first');z.writestr('a.txt','second')"],
  ['symlink', "i=zipfile.ZipInfo('link');i.create_system=3;i.external_attr=(0o120777<<16);z.writestr(i,'outside')"],
  ['excessive members', "[z.writestr(str(i)+'.txt','x') for i in range(2001)]"],
  ['member expansion', "z.writestr('large.txt',b'x'*(32*1024*1024+1))"],
]) {
  test(`ZIP rejects ${label} with a safe error`, async t => {
    const file = await fixture(t, 'unsafe.zip')
    generate(file.path, `import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w',compression=zipfile.ZIP_DEFLATED) as z:\n ${source}`)
    await assert.rejects(extract(file), error => {
      assert.match(error.message, /extraction.*(failed|limit)/i)
      assert.doesNotMatch(error.message, /outside|large\.txt/)
      return true
    })
    await assert.rejects(access(path.join(file.dir, 'outside.txt')))
  })
}

test('ZIP rejects NUL-truncated member names', async t => {
  const file = await fixture(t, 'nul.zip')
  generate(file.path, String.raw`
import sys,zipfile
with zipfile.ZipFile(sys.argv[1],'w') as z:z.writestr('a.txtX','invented')
b=open(sys.argv[1],'rb').read().replace(b'a.txtX',b'a.txt\x00')
open(sys.argv[1],'wb').write(b)
`)
  await assert.rejects(extract(file), /extraction.*failed/i)
})

test('ZIP rejects encrypted flags and excessive nesting', async t => {
  const encrypted = await fixture(t, 'encrypted.zip')
  generate(encrypted.path, String.raw`
import sys,zipfile,struct
with zipfile.ZipFile(sys.argv[1],'w') as z:z.writestr('a.txt','x')
b=bytearray(open(sys.argv[1],'rb').read())
for signature,offset in [(b'PK\x03\x04',6),(b'PK\x01\x02',8)]:
 p=b.index(signature)+offset
 struct.pack_into('<H',b,p,struct.unpack_from('<H',b,p)[0]|1)
open(sys.argv[1],'wb').write(b)
`)
  await assert.rejects(extract(encrypted), /extraction.*failed/i)
  const nested = await fixture(t, 'deep.zip')
  generate(nested.path, String.raw`
import io,sys,zipfile
data=b'invented'
for i in range(4):
 out=io.BytesIO()
 with zipfile.ZipFile(out,'w') as z:z.writestr('inner.zip' if i else 'a.txt',data)
 data=out.getvalue()
open(sys.argv[1],'wb').write(data)
`)
  await assert.rejects(extract(nested), /extraction.*failed/i)
})

test('top-level size is checked before reading a sparse oversized upload', async t => {
  const file = await fixture(t, 'too-large.txt', '')
  await truncate(file.path, 96 * 1024 * 1024 + 1)
  await assert.rejects(extract(file), /extraction.*(failed|limit)/i)
})

test('truncated text and row/cell caps are explicit review issues', async t => {
  const file = await fixture(t, 'large.txt', 'A'.repeat(256 * 1024 + 1))
  const { documents: [doc] } = await extract(file)
  assert.ok(Buffer.byteLength(doc.text) <= 256 * 1024)
  assert.match(doc.warnings.join(' '), /text.*limit|text.*truncat/i)
  const csv = await fixture(t, 'many.csv', Array.from({ length: 10002 }, () => '1,2').join('\n'))
  const { documents: [table] } = await extract(csv)
  assert.equal(table.tables[0].rows.length, 10000)
  assert.match(table.warnings.join(' '), /row.*limit/i)
  const wide = await fixture(t, 'wide.csv', Array.from({ length: 101 }, () => Array(1000).fill('0').join(',')).join('\n'))
  const { documents: [cells] } = await extract(wide)
  assert.ok(cells.tables[0].rows.flatMap(row => row.values).length <= 100000)
  assert.match(cells.warnings.join(' '), /cell.*limit/i)
})

test('malformed supported files retain a safe explicit failure and real digest', async t => {
  for (const name of ['corrupt.pdf', 'corrupt.xlsx', 'corrupt.png', 'corrupt.zip']) {
    const file = await fixture(t, name, 'INVENTED SECRET malformed bytes')
    const { documents: [doc] } = await extract(file)
    assert.match(doc.warnings.join(' '), /failed|corrupt/i)
    assert.match(doc.digest, /^[a-f0-9]{64}$/)
    assert.equal(doc.text, '')
    assert.doesNotMatch(doc.warnings.join(' '), /INVENTED SECRET/)
  }
})

test('pre-aborted extraction never starts a worker', async t => {
  const file = await fixture(t, 'notes.txt', 'invented')
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(extract(file, { signal: controller.signal }), { name: 'AbortError' })
})

test('cancellation kills the active worker and a configured worker timeout is bounded', async t => {
  const file = await fixture(t, 'notes.txt', 'invented')
  const executable = path.join(file.dir, 'slow-python')
  await writeFile(executable, `#!${python}\nimport time\ntime.sleep(0.4)\n`)
  await chmod(executable, 0o700)
  const controller = new AbortController()
  const promise = extract(file, { python: executable, signal: controller.signal })
  setTimeout(() => controller.abort(), 80)
  await assert.rejects(promise, { name: 'AbortError' })
  const previous = process.env.OPENTIN_GST_WORKER_TIMEOUT_MS
  process.env.OPENTIN_GST_WORKER_TIMEOUT_MS = '100'
  t.after(() => previous === undefined ? delete process.env.OPENTIN_GST_WORKER_TIMEOUT_MS : process.env.OPENTIN_GST_WORKER_TIMEOUT_MS = previous)
  await assert.rejects(extract(file, { python: executable }), /timed out/i)
})

test('OCR timeout is visible and worker temporary files are cleaned', async t => {
  const file = await fixture(t, 'scan.png')
  generate(file.path, imageSource + "\nimport sys\nimage.save(sys.argv[1],format='PNG')")
  const executable = path.join(file.dir, 'slow-ocr')
  await writeFile(executable, `#!${python}\nimport time\ntime.sleep(0.4)\n`)
  await chmod(executable, 0o700)
  const saved = { ...process.env }
  process.env.OPENTIN_GST_TESSERACT = executable
  process.env.OPENTIN_GST_OCR_TIMEOUT_SECONDS = '0.1'
  process.env.TMPDIR = file.dir
  t.after(() => { for (const key of ['OPENTIN_GST_TESSERACT', 'OPENTIN_GST_OCR_TIMEOUT_SECONDS', 'TMPDIR']) saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key] })
  const { documents: [doc] } = await extract(file)
  assert.match(doc.warnings.join(' '), /OCR.*(timeout|timed out)/i)
  assert.equal(doc.text, '')
  assert.deepEqual((await readdir(file.dir)).sort(), ['input', 'slow-ocr'])
})

test('worker output is byte bounded before accepting a giant unterminated event', async t => {
  const file = await fixture(t, 'notes.txt', 'invented')
  const executable = path.join(file.dir, 'noisy-python')
  await writeFile(executable, `#!${python}\nimport sys\nsys.stdout.write('x'*(33*1024*1024))\nsys.stdout.flush()\n`)
  await chmod(executable, 0o700)
  await assert.rejects(extract(file, { python: executable }), /output.*limit/i)
})

test('PDF page limit is visible and image dimensions are bounded before decoding', async t => {
  const pdf = await fixture(t, 'long.pdf')
  generate(pdf.path, "import sys\nfrom pypdf import PdfWriter\nw=PdfWriter()\nfor _ in range(101):w.add_blank_page(72,72)\nw.write(sys.argv[1])")
  const { documents: [pages] } = await extract(pdf)
  assert.equal(pages.pages.length, 100)
  assert.match(pages.warnings.join(' '), /page.*limit/i)
  const image = await fixture(t, 'huge.png')
  generate(image.path, "import sys\nfrom PIL import Image\nImage.new('1',(13000,2),1).save(sys.argv[1],format='PNG')")
  const { documents: [dimensions] } = await extract(image)
  assert.equal(dimensions.text, '')
  assert.match(dimensions.warnings.join(' '), /dimension.*limit/i)
})

test('a corrupt ZIP member is accounted for and does not hide later members', async t => {
  const file = await fixture(t, 'partly-corrupt.zip')
  generate(file.path, String.raw`
import sys,zipfile
with zipfile.ZipFile(sys.argv[1],'w') as z:
 z.writestr('broken.txt','FIRST INVENTED CONTENT')
 z.writestr('later.txt','LATER INVENTED CONTENT')
b=bytearray(open(sys.argv[1],'rb').read())
p=b.index(b'FIRST INVENTED CONTENT')
b[p]=88
open(sys.argv[1],'wb').write(b)
`)
  const { documents } = await extract(file)
  assert.equal(documents.length, 3)
  assert.equal(documents[1].path, 'invented/partly-corrupt.zip/broken.txt')
  assert.equal(documents[1].digest, null)
  assert.match(documents[1].warnings.join(' '), /failed|unreadable/i)
  assert.equal(documents[2].text, 'LATER INVENTED CONTENT')
})

test('XLSX rich strings retain only displayed source text and sparse columns obey the cell limit', async t => {
  const file = await fixture(t, 'strings.xlsx')
  generate(file.path, workbookSource + String.raw`
with zipfile.ZipFile(sys.argv[1]) as z:parts={n:z.read(n) for n in z.namelist()}
sheet=parts['xl/worksheets/sheet1.xml'].decode().replace('<c r="A3" t="inlineStr"><is><t>03/04/25</t></is></c>','<c r="A3" t="s"><v>0</v></c>')
parts['xl/worksheets/sheet1.xml']=sheet.replace('r="F3"','r="ZZZZ3"').encode()
parts['xl/sharedStrings.xml']=b'<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">\n <si>\n <r><t>Alpha </t></r>\n <r><t>Beta</t></r>\n </si>\n</sst>'
with zipfile.ZipFile(sys.argv[1],'w') as z:
 for name,data in parts.items():z.writestr(name,data)
`)
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.tables[0].rows[0].values[0], 'Alpha Beta')
  assert.ok(doc.tables[0].rows.flatMap(row => row.values).length <= 100000)
  assert.match(doc.warnings.join(' '), /cell.*limit/i)
})

test('CSV legacy encodings and malformed quotations require review', async t => {
  const file = await fixture(t, 'encoding.csv', Buffer.concat([Buffer.from('Memo,Amount\nInvented '), Buffer.from([0x96]), Buffer.from(',3.00\n')]))
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.tables[0].rows[1].values[0], 'Invented –')
  assert.match(doc.warnings.join(' '), /encoding.*review/i)
  const broken = await fixture(t, 'quotes.csv', 'Memo,Amount\n"unfinished,3.00')
  const { documents: [malformed] } = await extract(broken)
  assert.match(malformed.warnings.join(' '), /failed|corrupt/i)
})

test('the worker makes no network calls while preserving inert source strings', async t => {
  const file = await fixture(t, 'network.csv', 'Memo,Formula\nhttps://invalid.example,=WEBSERVICE("https://invalid.example")')
  const executable = path.join(file.dir, 'offline-python')
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  await writeFile(executable, `#!${python}\nimport runpy,socket\ndef denied(*args,**kwargs):raise RuntimeError('network is forbidden')\nsocket.socket=denied\nrunpy.run_path(${JSON.stringify(worker)},run_name='__main__')\n`)
  await chmod(executable, 0o700)
  const { documents: [doc] } = await extract(file, { python: executable })
  assert.equal(doc.tables[0].rows[1].values[0], 'https://invalid.example')
  assert.match(doc.tables[0].rows[1].values[1], /^=WEBSERVICE/)
})

test('scanned PDF pages with indirect resource dictionaries still receive OCR', async t => {
  const file = await fixture(t, 'indirect.pdf')
  generate(file.path, imageSource + String.raw`
import io,sys
from reportlab.pdfgen import canvas
from reportlab.lib.utils import ImageReader
from pypdf import PdfReader,PdfWriter
from pypdf.generic import NameObject
out=io.BytesIO()
c=canvas.Canvas(out,pagesize=(600,300))
c.drawImage(ImageReader(image),20,100,width=560,height=140)
c.save()
w=PdfWriter()
p=w.add_page(PdfReader(io.BytesIO(out.getvalue())).pages[0])
p[NameObject('/Resources')]=w._add_object(p['/Resources'])
w.write(sys.argv[1])
`)
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.pages[0].method, 'ocr')
  assert.match(doc.pages[0].text, /SYNTHETIC 2468/)
})

test('OCR with no recognized text is explicitly incomplete', async t => {
  const file = await fixture(t, 'blank.png')
  generate(file.path, "import sys\nfrom PIL import Image\nImage.new('RGB',(500,200),'white').save(sys.argv[1],format='PNG')")
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.text, '')
  assert.match(doc.warnings.join(' '), /no text|incomplete/i)
})

test('image decoding rejects unsupported actual formats before loading or OCR', async t => {
  const file = await fixture(t, 'disguised.png')
  generate(file.path, "import sys\nfrom PIL import Image\nImage.new('RGB',(500,200),'white').save(sys.argv[1],format='GIF')")
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.text, '')
  assert.match(doc.warnings.join(' '), /unsupported.*image.*format/i)
})

test('actual expanded bytes and total JSON are bounded independently of declared sizes', async t => {
  const file = await fixture(t, 'limits.txt', 'invented payload'.repeat(300))
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,json,sys,zipfile
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
out=io.BytesIO()
with zipfile.ZipFile(out,'w',compression=zipfile.ZIP_DEFLATED) as z:z.writestr('invented.txt',b'x'*2048)
m.EXPANDED_BYTES=1024
with zipfile.ZipFile(io.BytesIO(out.getvalue())) as z:
 try:m.read_member(z,z.infolist()[0],{'expanded':0})
 except m.LimitError:pass
 else:raise AssertionError('actual expansion must be bounded')
m.JSON_BYTES=2048
sys.stdin=io.TextIOWrapper(io.BytesIO(json.dumps({'path':sys.argv[2],'name':'limits.txt','relativePath':'limits.txt'}).encode()))
assert m.main()==1,'total JSON must reject overflow'
`, worker, file.path], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /"type":"error"/)
  assert.doesNotMatch(result.stdout, /invented payload/)
})

test('workbook ZIP expansion shares the enclosing archive budget', async t => {
  const file = await fixture(t, 'budget.xlsx')
  generate(file.path, workbookSource)
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,sys,zipfile
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
data=open(sys.argv[2],'rb').read()
with zipfile.ZipFile(io.BytesIO(data)) as z:total=sum(i.file_size for i in z.infolist())
m.EXPANDED_BYTES=total+100
try:m.sheet_tables(data,{'tables':[],'warnings':[]},{'expanded':200,'cells':0})
except m.LimitError:pass
else:raise AssertionError('workbook expansion must share total archive budget')
`, worker, file.path], { encoding: 'utf8' })
  assert.equal(result.status, 0, 'Workbook internal XML counts toward the same expansion limit')
})

test('cancelling active local OCR kills its process and removes private worker scratch files', async t => {
  const file = await fixture(t, 'cancel.png')
  generate(file.path, imageSource + "\nimport sys\nimage.save(sys.argv[1],format='PNG')")
  const executable = path.join(file.dir, 'waiting-ocr')
  const pidFile = path.join(file.dir, 'ocr-pid')
  await writeFile(executable, `#!${python}\nimport os,signal,time\nsignal.signal(signal.SIGTERM,signal.SIG_IGN)\nopen(${JSON.stringify(pidFile)},'w').write(str(os.getpid()))\ntime.sleep(10)\n`)
  await chmod(executable, 0o700)
  const saved = { ...process.env }
  process.env.OPENTIN_GST_TESSERACT = executable
  process.env.TMPDIR = file.dir
  t.after(() => { for (const key of ['OPENTIN_GST_TESSERACT', 'TMPDIR']) saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key] })
  const controller = new AbortController()
  const promise = extract(file, { signal: controller.signal })
  const rejection = assert.rejects(promise, { name: 'AbortError' })
  for (let attempt = 0; attempt < 200 && !existsSync(pidFile); attempt++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(existsSync(pidFile), 'The local OCR child started')
  controller.abort()
  await rejection
  const pid = Number(await readFile(pidFile, 'utf8'))
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.deepEqual((await readdir(file.dir)).sort(), ['input', 'ocr-pid', 'waiting-ocr'])
})

test('native PDF text with inline images explicitly reports partial extraction', async t => {
  const file = await fixture(t, 'inline-image.pdf')
  generate(file.path, imageSource + String.raw`
import sys
from reportlab.pdfgen import canvas
c=canvas.Canvas(sys.argv[1],pagesize=(600,300))
c.drawString(40,250,'NATIVE INLINE SYNTHETIC PAGE')
c.drawInlineImage(image,20,100,width=560,height=140)
c.save()
`)
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.pages[0].method, 'text')
  assert.match(doc.pages[0].text, /NATIVE INLINE SYNTHETIC PAGE/)
  assert.match(doc.pages[0].warnings.join(' '), /mixed.*partial/i)
  assert.match(doc.warnings.join(' '), /mixed.*partial/i)
})

test('XLSX inline and shared text exclude phonetic annotations from base text and rich runs', async t => {
  const file = await fixture(t, 'phonetics.xlsx')
  generate(file.path, workbookSource + String.raw`
with zipfile.ZipFile(sys.argv[1]) as z:parts={n:z.read(n) for n in z.namelist()}
namespace='http://schemas.openxmlformats.org/spreadsheetml/2006/main'
base='<t>Tokyo</t><rPh sb="0" eb="5"><t>Pronunciation</t></rPh>'
runs='<r><t>Metro</t></r><r><t>City</t></r><rPh sb="0" eb="9"><t>Annotation</t></rPh>'
parts['xl/worksheets/sheet1.xml']=('<worksheet xmlns="'+namespace+'"><sheetData><row r="1"><c r="A1" t="inlineStr"><is>'+base+'</is></c><c r="B1" t="inlineStr"><is>'+runs+'</is></c><c r="C1" t="s"><v>0</v></c><c r="D1" t="s"><v>1</v></c></row></sheetData></worksheet>').encode()
parts['xl/sharedStrings.xml']=('<sst xmlns="'+namespace+'"><si>'+base+'</si><si>'+runs+'</si></sst>').encode()
parts['[Content_Types].xml']=parts['[Content_Types].xml'].replace(b'</Types>',b'<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>')
with zipfile.ZipFile(sys.argv[1],'w') as z:
 for name,data in parts.items():z.writestr(name,data)
`)
  const { documents: [doc] } = await extract(file)
  assert.deepEqual(doc.tables[0].rows[0].values, ['Tokyo', 'MetroCity', 'Tokyo', 'MetroCity'])
})

test('bridge removes owner-private scratch after a worker is forcibly killed', async t => {
  const file = await fixture(t, 'forced.txt', 'invented')
  const executable = path.join(file.dir, 'hard-kill-python')
  const modeFile = path.join(file.dir, 'scratch-mode')
  await writeFile(executable, `#!${python}\nimport json,os,signal,sys,tempfile\nfrom pathlib import Path\nr=json.load(sys.stdin)\nroot=r.get('scratchRoot') or tempfile.gettempdir()\nPath(${JSON.stringify(modeFile)}).write_text(oct(os.stat(root).st_mode & 0o777))\np=Path(tempfile.mkdtemp(prefix='gst-extract-',dir=root))\n(p/'document.pdf').write_bytes(b'INVENTED PRIVATE SCRATCH')\nos.kill(os.getpid(),signal.SIGKILL)\n`)
  await chmod(executable, 0o700)
  const previous = process.env.TMPDIR
  process.env.TMPDIR = file.dir
  t.after(() => previous === undefined ? delete process.env.TMPDIR : process.env.TMPDIR = previous)
  await assert.rejects(extract(file, { python: executable }), /extraction.*failed/i)
  assert.equal(await readFile(modeFile, 'utf8'), '0o700')
  assert.deepEqual((await readdir(file.dir)).sort(), ['hard-kill-python', 'input', 'scratch-mode'])
})

test('bridge cleans scratch after spawn errors and pre-aborted requests', async t => {
  const file = await fixture(t, 'notes.txt', 'invented')
  const previous = process.env.TMPDIR
  process.env.TMPDIR = file.dir
  t.after(() => previous === undefined ? delete process.env.TMPDIR : process.env.TMPDIR = previous)
  await assert.rejects(extract(file, { python: path.join(file.dir, 'missing-python') }), /could not start/i)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(extract(file, { signal: controller.signal }), { name: 'AbortError' })
  assert.deepEqual(await readdir(file.dir), ['input'])
})

test('bridge can place owned scratch under a trusted job root without deleting that root', async t => {
  const file = await fixture(t, 'notes.txt', 'invented')
  const executable = path.join(file.dir, 'scratch-python')
  const location = path.join(file.dir, 'scratch-location')
  await writeFile(executable, `#!${python}\nimport json,sys\nfrom pathlib import Path\nr=json.load(sys.stdin)\nPath(${JSON.stringify(location)}).write_text(r['scratchRoot'])\nprint(json.dumps({'type':'result','result':{'documents':[]}}))\n`)
  await chmod(executable, 0o700)
  await extract(file, { python: executable, temporaryRoot: file.dir })
  const scratch = await readFile(location, 'utf8')
  assert.equal(path.dirname(scratch), file.dir)
  await assert.rejects(access(scratch))
  assert.equal(await readFile(file.path, 'utf8'), 'invented')
  assert.deepEqual((await readdir(file.dir)).sort(), ['input', 'scratch-location', 'scratch-python'])
})

test('repeated XLSX shared strings consume the output budget before rows are retained', async t => {
  const file = await fixture(t, 'repeated.xlsx')
  generate(file.path, workbookSource + String.raw`
with zipfile.ZipFile(sys.argv[1]) as z:parts={n:z.read(n) for n in z.namelist()}
namespace='http://schemas.openxmlformats.org/spreadsheetml/2006/main'
rows=''.join('<row r="'+str(i)+'"><c r="A'+str(i)+'" t="s"><v>0</v></c></row>' for i in range(1,3001))
parts['xl/worksheets/sheet1.xml']=('<worksheet xmlns="'+namespace+'"><sheetData>'+rows+'</sheetData></worksheet>').encode()
parts['xl/sharedStrings.xml']=('<sst xmlns="'+namespace+'"><si><t>'+('S'*16384)+'</t></si></sst>').encode()
with zipfile.ZipFile(sys.argv[1],'w',compression=zipfile.ZIP_DEFLATED) as z:
 for name,data in parts.items():z.writestr(name,data)
`)
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,json,sys
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
m.JSON_BYTES=256*1024
original=m.append_row
retained=[0]
def append(*args,**kwargs):
 result=original(*args,**kwargs)
 retained[0]=max(retained[0],len(args[0]))
 if retained[0]>32:raise AssertionError('source row retention exceeded scaled capacity')
 return result
m.append_row=append
original_dumps=m.json.dumps
def guarded(value,*args,**kwargs):
 if isinstance(value,dict) and value.get('tables'):
  if any(len(table.get('rows',[]))>32 for table in value['tables']):raise AssertionError('whole oversized object passed to dumps')
 return original_dumps(value,*args,**kwargs)
m.json.dumps=guarded
sys.stdin=io.TextIOWrapper(io.BytesIO(json.dumps({'path':sys.argv[2],'name':'repeated.xlsx','relativePath':'repeated.xlsx'}).encode()))
sys.stdout=io.StringIO()
status=m.main()
assert status==1,'scaled output capacity must reject the source'
assert retained[0]<=32,'rows must be bounded before retention'
assert all(json.loads(line)['type']!='result' for line in sys.stdout.getvalue().splitlines())
`, worker, file.path], { encoding: 'utf8' })
  assert.equal(result.status, 0, 'Repeated references cannot create a giant retained JSON result')
})

test('output budgets count escaped Unicode, control characters, duplicated PDF text and archive documents', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  for (const value of ['\u2028'.repeat(1024), '\u0000'.repeat(1024)]) {
    const file = await fixture(t, 'escaped.txt', value)
    const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,json,sys
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
m.JSON_BYTES=4096
sys.stdin=io.TextIOWrapper(io.BytesIO(json.dumps({'path':sys.argv[2],'name':'escaped.txt','relativePath':'escaped.txt'}).encode()))
sys.stdout=io.StringIO()
assert m.main()==1
assert all(json.loads(line)['type']!='result' for line in sys.stdout.getvalue().splitlines())
`, worker, file.path], { encoding: 'utf8' })
    assert.equal(result.status, 0, 'Escaped bytes count toward output capacity')
  }
  const pdf = await fixture(t, 'duplicated.pdf')
  generate(pdf.path, "import sys\nfrom reportlab.pdfgen import canvas\nc=canvas.Canvas(sys.argv[1]);c.drawString(10,500,'SYNTHETIC_DUPLICATED '+('A'*7000));c.save()")
  const archive = await fixture(t, 'cumulative.zip')
  generate(archive.path, "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z:\n z.writestr('one.txt','SYNTHETIC_CUMULATIVE '+('B'*3000))\n z.writestr('two.txt','SYNTHETIC_CUMULATIVE '+('C'*3000))")
  for (const [file, limit, marker] of [[pdf, 10000, 'SYNTHETIC_DUPLICATED'], [archive, 5000, 'SYNTHETIC_CUMULATIVE']]) {
    const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,json,sys
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
m.JSON_BYTES=int(sys.argv[3])
sys.stdin=io.TextIOWrapper(io.BytesIO(json.dumps({'path':sys.argv[2],'name':sys.argv[4],'relativePath':sys.argv[4]}).encode()))
sys.stdout=io.StringIO()
assert m.main()==1
assert sys.argv[5] not in sys.stdout.getvalue(),'capacity must fail before a partial result is emitted'
`, worker, file.path, String(limit), file.name, marker], { encoding: 'utf8' })
    assert.equal(result.status, 0, 'Duplicated and cumulative source strings count before serialization')
  }
})

test('native PDF NUL characters become visible replacements in page and document text', async t => {
  const file = await fixture(t, 'nul-text.pdf')
  generate(file.path, String.raw`
import sys
from pypdf import PdfWriter,PdfReader
from pypdf.generic import DictionaryObject,NameObject,DecodedStreamObject
w=PdfWriter()
p=w.add_blank_page(600,800)
font=DictionaryObject({NameObject('/Type'):NameObject('/Font'),NameObject('/Subtype'):NameObject('/Type1'),NameObject('/BaseFont'):NameObject('/Helvetica'),NameObject('/Encoding'):NameObject('/WinAnsiEncoding')})
p[NameObject('/Resources')]=DictionaryObject({NameObject('/Font'):DictionaryObject({NameObject('/F1'):w._add_object(font)})})
stream=DecodedStreamObject()
stream.set_data(b'BT /F1 12 Tf 72 700 Td (SYNTHETIC\000TEXT) Tj ET')
p[NameObject('/Contents')]=w._add_object(stream)
w.write(sys.argv[1])
assert '\x00' in PdfReader(sys.argv[1]).pages[0].extract_text(),'synthetic source must actually extract NUL'
`)
  const original = await readFile(file.path)
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.pages[0].method, 'text')
  assert.equal(doc.pages[0].text, 'SYNTHETIC�TEXT')
  assert.equal(doc.text, 'SYNTHETIC�TEXT')
  assert.match(doc.pages[0].warnings.join(' '), /NUL.*replaced.*review/i)
  assert.match(doc.warnings.join(' '), /NUL.*replaced.*review/i)
  assert.equal(doc.digest, createHash('sha256').update(original).digest('hex'))
})

test('NUL sanitization covers text and table cells while preserving tabs, line breaks and provenance', async t => {
  const cases = [
    ['controls.txt', 'Before\0After\tTabbed\r\nNext\n'],
    ['controls.csv', 'Memo,Amount\r\n"Before\0After\tTabbed\nNext",12.3000\r\n'],
    ['controls.qif', '!Type:Bank\nD03/04/25\nT-12.3000\nPBefore\0After\tTabbed\n^\n'],
  ]
  for (const [name, original] of cases) {
    const file = await fixture(t, name, original)
    const { documents: [doc] } = await extract(file)
    assert.equal(doc.text, original.replaceAll('\0', '�'))
    assert.equal(doc.digest, createHash('sha256').update(original).digest('hex'))
    assert.equal(doc.path, `invented/${name}`)
    assert.equal(doc.size, Buffer.byteLength(original))
    assert.match(doc.warnings.join(' '), /NUL.*replaced.*review/i)
    for (const table of doc.tables) for (const row of table.rows) for (const cell of row.values) assert.ok(cell === null || !cell.includes('\0'))
    if (name.endsWith('.csv')) assert.deepEqual(doc.tables[0].rows[1].values, ['Before�After\tTabbed\nNext', '12.3000'])
    if (name.endsWith('.qif')) assert.deepEqual(doc.tables[0].rows[3].values, ['P', 'Before�After\tTabbed'])
  }
  const capped = await fixture(t, 'many-nul.txt', '\0'.repeat(100000))
  const { documents: [doc] } = await extract(capped)
  assert.ok(Buffer.byteLength(doc.text) <= 256 * 1024)
  assert.ok(doc.text.startsWith('�'))
  assert.match(doc.warnings.join(' '), /text.*limit/i)
})

test('an 80 MiB top-level ZIP is read lazily with exact streamed provenance', async t => {
  const file = await fixture(t, 'large-stored.zip')
  generate(file.path, String.raw`
import sys,zipfile
block=b'SYNTHETIC ARCHIVE PADDING'.ljust(65536,b'.')
with zipfile.ZipFile(sys.argv[1],'w',compression=zipfile.ZIP_STORED) as z:
 for i in range(8):
  with z.open('invented-'+str(i)+'.bin','w') as member:
   for _ in range(160):member.write(block)
 z.writestr('note.txt','SYNTHETIC STREAMED NOTE')
`)
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import hashlib,importlib.util,io,json,sys,tracemalloc
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
sys.stdin=io.TextIOWrapper(io.BytesIO(json.dumps({'path':sys.argv[2],'name':'large-stored.zip','relativePath':'large-stored.zip'}).encode()))
sys.stdout=io.StringIO()
tracemalloc.start()
assert m.main()==0
peak=tracemalloc.get_traced_memory()[1]
assert peak<64*1024*1024,'top-level archive must not be retained as whole bytes; peakMiB='+str(round(peak/1024/1024,1))
result=[json.loads(line) for line in sys.stdout.getvalue().splitlines()][-1]['result']
assert len(result['documents'])==10
with open(sys.argv[2],'rb') as source:expected=hashlib.file_digest(source,'sha256').hexdigest()
assert result['documents'][0]['digest']==expected
assert result['documents'][0]['size']>80*1024*1024
assert result['documents'][-1]['text']=='SYNTHETIC STREAMED NOTE'
assert all(document['parentPath']=='large-stored.zip' for document in result['documents'][1:])
sys.__stdout__.write(str(round(peak/1024/1024,2)))
`, worker, file.path], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Large archive uses bounded source allocations')
  t.diagnostic(`80 MiB synthetic ZIP peak traced allocation: ${result.stdout} MiB`)
})

test('OCR closes original and converted pixel buffers before launching the subprocess without copying RGB', async t => {
  const file = await fixture(t, 'lifetime.png')
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,sys,tempfile
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
original_open,original_convert=Image.open,Image.Image.convert
opened,converted=[],[]
def image_open(*args,**kwargs):
 image=original_open(*args,**kwargs);opened.append(image);return image
def convert(image,*args,**kwargs):
 result=original_convert(image,*args,**kwargs);converted.append(result);return result
Image.open=image_open;Image.Image.convert=convert
def closed(image):
 try:image.getpixel((0,0))
 except ValueError:return True
 return False
def local(args):
 assert all(closed(image) for image in opened+converted),'all decoded pixel cores must close before OCR'
 with original_open(args[1]) as prepared:
  assert prepared.size==(160,80),'OCR input resolution must be preserved'
  assert prepared.getpixel((0,0))==(90,90,90)
 return b'SYNTHETIC OCR'
m.run_local=local
with tempfile.TemporaryDirectory() as directory:
 for mode in ['RGB','RGBA']:
  opened.clear();converted.clear()
  source=Image.new(mode,(160,80),(90,90,90) if mode=='RGB' else (90,90,90,255))
  data=io.BytesIO();source.save(data,format='PNG');source.close()
  assert m.ocr_image(data.getvalue(),{'warnings':[]},directory)=='SYNTHETIC OCR'
  assert len(converted)==(0 if mode=='RGB' else 1),'RGB input must not be redundantly copied'
`, worker, file.path], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Pixel buffers are released before OCR')
})

test('native OCR and rendering subprocess thread pools are bounded without mutating parent configuration', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,json,os,sys
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
keys=['OMP_THREAD_LIMIT','OMP_NUM_THREADS','OPENBLAS_NUM_THREADS','MKL_NUM_THREADS','VECLIB_MAXIMUM_THREADS','NUMEXPR_NUM_THREADS']
for key in keys:os.environ[key]='9'
source='import json,os;print(json.dumps({key:os.environ.get(key) for key in '+repr(keys)+'}))'
actual=json.loads(m.run_local([sys.executable,'-c',source]))
assert all(actual[key]=='1' for key in keys),'native subprocess pools must have one thread'
assert all(os.environ[key]=='9' for key in keys),'parent environment must remain unchanged'
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Native subprocess thread pools are bounded')
})

test('large TXT CSV and QIF sources are decoded and parsed incrementally within bounded memory', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  for (const [name, line, repeats, memoryMiB] of [
    ['large.txt', 'A'.repeat(1024), 80 * 1024, 16],
    ['large.csv', '2025-01-02,-12.3000,Invented source\n', 450000, 32],
    ['large.qif', 'T-12.3000\n', 1600000, 32],
  ]) {
    const file = await fixture(t, name)
    generate(file.path, `import sys\nblock=${JSON.stringify(line)}.encode()\nwith open(sys.argv[1],'wb') as source:\n for _ in range(${repeats}):source.write(block)`)
    const result = spawnSync(python, ['-c', String.raw`
import hashlib,importlib.util,io,json,sys,tracemalloc
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
sys.stdin=io.TextIOWrapper(io.BytesIO(json.dumps({'path':sys.argv[2],'name':sys.argv[3],'relativePath':sys.argv[3]}).encode()))
sys.stdout=io.StringIO()
tracemalloc.start()
assert m.main()==0
peak=tracemalloc.get_traced_memory()[1]
assert peak<int(sys.argv[4])*1024*1024,'source decode/line buffers exceeded capacity; peakMiB='+str(round(peak/1024/1024,1))
doc=[json.loads(line) for line in sys.stdout.getvalue().splitlines()][-1]['result']['documents'][0]
assert len(doc['text'].encode())<=256*1024
assert any('Text limit' in warning for warning in doc['warnings'])
if not sys.argv[3].endswith('.txt'):
 assert len(doc['tables'][0]['rows'])==10000
 assert any('row limit' in warning for warning in doc['warnings'])
 assert doc['tables'][0]['rows'][0]['number']==1
 if sys.argv[3].endswith('.csv'):assert doc['tables'][0]['rows'][0]['values']==['2025-01-02','-12.3000','Invented source']
 else:assert doc['tables'][0]['rows'][0]['values']==['T','-12.3000']
with open(sys.argv[2],'rb') as source:expected=hashlib.file_digest(source,'sha256').hexdigest()
assert doc['digest']==expected
sys.__stdout__.write(str(round(peak/1024/1024,2)))
`, worker, file.path, name, String(memoryMiB)], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr || `Bounded ${name} extraction`)
    t.diagnostic(`${name} peak traced allocation: ${result.stdout} MiB`)
  }
})

test('streamed text preserves UTF-16, late encoding fallback, mixed QIF line separators and CSV physical rows', async t => {
  const utf16 = await fixture(t, 'utf16.csv', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Memo,Amount\r\n"Invented\r\nsource",12.3000\r\n', 'utf16le')]))
  const { documents: [unicode] } = await extract(utf16)
  assert.deepEqual(unicode.tables[0].rows[1], { number: 2, values: ['Invented\r\nsource', '12.3000'], formulas: [] })
  assert.match(unicode.warnings.join(' '), /UTF-16/)
  const fallback = await fixture(t, 'late.txt', Buffer.concat([Buffer.alloc(300000, 65), Buffer.from([0x96])]))
  const { documents: [legacy] } = await extract(fallback)
  assert.match(legacy.warnings.join(' '), /Encoding fallback/)
  assert.match(legacy.warnings.join(' '), /Text limit/)
  const qif = await fixture(t, 'separators.qif', 'T-1.00\r\nPSynthetic\rLFees\vSPart\f$-1.00\u0085^\u2028D03/04/25\u2029MEnd')
  const { documents: [lines] } = await extract(qif)
  assert.deepEqual(lines.tables[0].rows.map(row => row.values), [['T', '-1.00'], ['P', 'Synthetic'], ['L', 'Fees'], ['S', 'Part'], ['$', '-1.00'], ['^', ''], ['D', '03/04/25'], ['M', 'End']])
})

test('oversize top-level images fail the image byte limit before allocating their source bytes', async t => {
  const file = await fixture(t, 'large-image.png', '')
  await truncate(file.path, 32 * 1024 * 1024 + 1)
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,json,sys,tracemalloc
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
sys.stdin=io.TextIOWrapper(io.BytesIO(json.dumps({'path':sys.argv[2],'name':'large-image.png','relativePath':'large-image.png'}).encode()))
sys.stdout=io.StringIO()
tracemalloc.start()
assert m.main()==0
peak=tracemalloc.get_traced_memory()[1]
assert peak<16*1024*1024,'oversize image must be rejected without buffering it'
doc=[json.loads(line) for line in sys.stdout.getvalue().splitlines()][-1]['result']['documents'][0]
assert any('Image byte limit' in warning for warning in doc['warnings'])
assert doc['text']==''
`, worker, file.path], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Oversize image source is not buffered')
})

test('streamed CRLF boundaries and final QIF lines retain exact physical row accounting', async t => {
  const prefix = 'A'.repeat(8191)
  const csv = await fixture(t, 'boundary.csv', `${prefix}\r\n03/04/25,12.3000\r\n"quoted\r\nsource",4.00\r\n`)
  const { documents: [table] } = await extract(csv)
  assert.deepEqual(table.tables[0].rows.map(row => [row.number, row.values]), [[1, [prefix]], [2, ['03/04/25', '12.3000']], [3, ['quoted\r\nsource', '4.00']]])
  for (const [ending, expected] of [['\r', [['P', prefix], ['^', '']]], ['\r\n', [['P', prefix], ['^', '']]], ['', [['P', prefix], ['^', '']]]]) {
    const qif = await fixture(t, 'boundary.qif', `P${prefix}\r\n^${ending}`)
    const { documents: [lines] } = await extract(qif)
    assert.deepEqual(lines.tables[0].rows.map(row => row.values), expected)
  }
})

test('safe JPEG and PNG OCR uses byte-identical private originals without decoding Python pixels', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,sys,tempfile
from pathlib import Path
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
sources=[]
for format,mode in [('JPEG','RGB'),('JPEG','L'),('PNG','RGB'),('PNG','L'),('PNG','1')]:
 image=Image.new(mode,(320,160),(90,90,90) if mode=='RGB' else 1 if mode=='1' else 90)
 stream=io.BytesIO();image.save(stream,format=format);image.close()
 sources.append((format,stream.getvalue()))
def forbidden(*args,**kwargs):raise AssertionError('safe image must not decode/convert/re-encode pixels')
Image.Image.load=forbidden;Image.Image.convert=forbidden;Image.Image.save=forbidden
for format,data in sources:
 with tempfile.TemporaryDirectory() as directory:
  def local(args):
   path=Path(args[1]);assert path.parent==Path(directory)
   assert path.read_bytes()==data,'native input must be byte-identical to source'
   return b'SYNTHETIC ORIGINAL'
  m.run_local=local
  assert m.ocr_image(data,{'warnings':[]},directory)=='SYNTHETIC ORIGINAL'
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Safe source bypasses Python pixel allocation')
})

test('accepted high-resolution sources reach native OCR at bounded pixels with provenance and explicit review warning', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import hashlib,importlib.util,io,sys,tempfile,weakref
from pathlib import Path
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
original_open=Image.open
original_convert=Image.Image.convert
original_load=Image.Image.load
real_local=m.run_local
opened=[]
def tracked_open(*args,**kwargs):
 image=original_open(*args,**kwargs);opened.append(weakref.ref(image));return image
def tracked_convert(*args,**kwargs):
 image=original_convert(*args,**kwargs);opened.append(weakref.ref(image));return image
Image.open=tracked_open;Image.Image.convert=tracked_convert
def bounded_load(self,*args,**kwargs):
 assert self.width*self.height<=8_000_000,'Python must not decode above-budget source pixels'
 assert not (self.format=='PNG' and self.mode=='RGB' and self._im is None),'verified native RGB output must stay byte-identical without Python pixel decoding'
 return original_load(self,*args,**kwargs)
for format,mode,dimensions in [('PNG','RGB',(5000,5000)),('JPEG','RGB',(4000,3000)),('PNG','RGBA',(4000,3000)),('JPEG','CMYK',(4000,3000))]:
 image=Image.new(mode,dimensions);stream=io.BytesIO();image.save(stream,format=format);image.close();data=stream.getvalue()
 digest=hashlib.sha256(data).hexdigest();opened.clear()
 with tempfile.TemporaryDirectory() as directory:
  def local(args,**kwargs):
   if len(args)>1 and args[1] in ('pngload','jpegload') or '--size' in args:
    if args[1] in ('pngload','jpegload'):
     assert args[3].endswith('ocr-stream.tif[compression=none,tile,tile-width=128,tile-height=128,strip]'),'the trusted intermediate must use tiled TIFF'
    return real_local(args,**kwargs)
   prepared=Path(args[1]);assert prepared.parent==Path(directory) and prepared.name in ('ocr.png','ocr-rgb.png')
   assert prepared.stat().st_mode&0o777==0o600,'derived OCR raster must stay owner-private'
   assert prepared.read_bytes()!=data,'OCR uses a derived private raster, not a changed original'
   for reference in opened:
    source=reference()
    if source is None:continue
    try:source.getpixel((0,0))
    except ValueError:pass
    else:raise AssertionError('Python pixel cores must close before native OCR starts')
   with original_open(prepared) as raster:
    assert raster.format=='PNG' and raster.mode=='RGB'
    assert raster.width*raster.height<=8_000_000,'native OCR must be bounded to eight megapixels'
    assert raster.width<dimensions[0] and raster.height<dimensions[1]
    assert abs(raster.width/raster.height-dimensions[0]/dimensions[1])<0.002
   return b'SYNTHETIC BOUNDED 42.00'
  def checked(args,**kwargs):
   try:return local(args,**kwargs)
   except Exception:
    import traceback;traceback.print_exc();raise
  m.run_local=checked
  documents=[]
  Image.Image.load=bounded_load
  doc=m.extract_bytes(data,'large.'+format.lower(),'synthetic/large.'+format.lower(),documents,{'expanded':0,'members':0,'cells':0},directory)
  Image.Image.load=original_load
  assert doc['text']=='SYNTHETIC BOUNDED 42.00',doc['warnings']
  assert len(documents)==1 and doc['digest']==digest and doc['size']==len(data)
  assert doc['path'].startswith('synthetic/large.') and doc['kind']=='image'
  assert any('resampled' in warning.lower() and 'review' in warning.lower() for warning in doc['warnings'])
  assert hashlib.sha256(data).hexdigest()==digest
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'High-resolution accepted sources use bounded native input')
})

test('large private PDF raster paths share the OCR pixel budget and corrupt PNG CRCs remain rejected', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import hashlib,importlib.util,io,sys,tempfile
from pathlib import Path
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
image=Image.new('RGB',(4000,3000),'white');stream=io.BytesIO();image.save(stream,format='PNG');image.close();raw=stream.getvalue()
real_local=m.run_local
with tempfile.TemporaryDirectory() as directory:
 owned=Path(directory)/'page.png';owned.write_bytes(raw)
 def local(args,**kwargs):
  if len(args)>1 and args[1] in ('pngload','jpegload') or '--size' in args:return real_local(args,**kwargs)
  assert Path(args[1])!=owned,'large rendered paths must not bypass the native pixel budget'
  with Image.open(args[1]) as raster:assert raster.width*raster.height<=8_000_000
  return b'SYNTHETIC PAGE 42.00'
 m.run_local=local
 doc={'warnings':[]}
 assert m.ocr_image(owned,doc,directory,expected_format='PNG')=='SYNTHETIC PAGE 42.00'
 assert owned.read_bytes()==raw,'rendered source bytes remain intact'
 assert any('resampled' in warning.lower() for warning in doc['warnings'])
 damaged=bytearray(raw);index=damaged.index(b'IDAT');length=int.from_bytes(damaged[index-4:index],'big');damaged[index+4+length]^=1
 calls=[]
 def forbidden(args):calls.append(args);raise AssertionError('corrupt PNG CRC must fail before native OCR')
 m.run_local=forbidden
 doc={'warnings':[]}
 assert m.ocr_image(bytes(damaged),doc,directory,expected_format='PNG')==''
 assert any('OCR failed' in warning for warning in doc['warnings'])
 assert not calls,'corrupt large sources cannot reach native OCR'
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'PDF raster paths and PNG integrity share the guard')
})

test('safe JPEG at the eight-megapixel OCR boundary stays byte-identical without a Python decoded image core', async t => {
  const file = await fixture(t, 'full-resolution.jpg')
  generate(file.path, "import sys\nfrom PIL import Image,ImageDraw,ImageFont\nimage=Image.new('RGB',(3200,2500),'white')\nImageDraw.Draw(image).text((150,300),'SYNTHETIC FULL RESOLUTION',fill='black',font=ImageFont.load_default(size=160))\nimage.save(sys.argv[1],format='JPEG',quality=95);image.close()")
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,resource,sys,tempfile
from pathlib import Path
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
data=Path(sys.argv[2]).read_bytes()
baseline=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
with tempfile.TemporaryDirectory() as directory:
 def local(args):
  assert Path(args[1]).is_file()
  return b'SYNTHETIC FULL RESOLUTION'
 m.run_local=local
 assert m.ocr_image(data,{'warnings':[]},directory)=='SYNTHETIC FULL RESOLUTION'
peak=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
delta=(peak-baseline)/(1024*1024 if sys.platform=='darwin' else 1024)
assert delta<32,'passthrough must not allocate8Mpixel core; RSSdeltaMiB='+str(round(delta,1))
print(round(delta,2))
`, worker, file.path], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Full-resolution source needs no Python pixel core')
  t.diagnostic(`8 megapixel JPEG Python peak RSS growth: ${result.stdout.trim()} MiB`)
  const { documents: [doc] } = await extract(file)
  assert.match(doc.text, /SYNTHETIC FULL RESOLUTION/)
  assert.equal(doc.digest, createHash('sha256').update(await readFile(file.path)).digest('hex'))
})

test('large progressive interlaced and animated sources remain accounted partial evidence without decoding pixels', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import hashlib,importlib.util,io,struct,sys,tempfile,zlib
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
image=Image.new('RGB',(4000,3000),'white')
jpg=io.BytesIO();image.save(jpg,format='JPEG',progressive=True)
plain=io.BytesIO();image.save(plain,format='PNG');raw=plain.getvalue()
baseline=io.BytesIO();image.save(baseline,format='JPEG');image.close()
def chunk(kind,data):return struct.pack('>I',len(data))+kind+data+struct.pack('>I',zlib.crc32(kind+data)&0xffffffff)
interlaced=bytearray(raw);interlaced[28]=1;interlaced[29:33]=struct.pack('>I',zlib.crc32(interlaced[12:29])&0xffffffff)
animated=raw[:33]+chunk(b'acTL',struct.pack('>II',1,0))+chunk(b'fcTL',struct.pack('>IIIIIHHBB',0,4000,3000,0,0,1,10,0,0))+raw[33:]
sources=[('progressive.jpg',jpg.getvalue()),('interlaced.png',bytes(interlaced)),('animated.png',animated)]
def forbidden(*args,**kwargs):raise AssertionError('unsafe large source must not decode pixels or start a native command')
Image.Image.load=forbidden;m.run_local=forbidden
for name,data in sources:
 with tempfile.TemporaryDirectory() as directory:
  documents=[]
  doc=m.extract_bytes(data,name,'synthetic/'+name,documents,{'expanded':0,'members':0,'cells':0},directory)
  assert len(documents)==1 and doc['digest']==hashlib.sha256(data).hexdigest() and doc['size']==len(data)
  assert doc['text']=='' and doc['kind']=='image'
  assert any('bounded OCR not attempted' in warning and 'review' in warning for warning in doc['warnings']),doc['warnings']
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Unsafe large decoding stays an explicit reviewed source')
})

test('large baseline JPEG trailing bytes are sanitized while truncated JPEG remains explicit incomplete evidence', async t => {
  const file = await fixture(t, 'large-trailing.jpg')
  generate(file.path, String.raw`
import sys
from PIL import Image,ImageDraw,ImageFont
image=Image.new('RGB',(4000,3000),'white')
ImageDraw.Draw(image).text((200,300),'SYNTHETIC TRAILING TOTAL 42.00',fill='black',font=ImageFont.load_default(size=120))
image.save(sys.argv[1],format='JPEG',quality=90);image.close()
`)
  const original = await readFile(file.path)
  const trailing = Buffer.concat([original, Buffer.from('SYNTHETIC HARMLESS TRAILING SOURCE BYTES')])
  await writeFile(file.path, trailing)
  const { documents: [doc] } = await extract(file)
  assert.match(doc.text, /SYNTHETIC TRAILING TOTAL 42\.00/)
  assert.equal(doc.digest, createHash('sha256').update(trailing).digest('hex'))
  assert.equal(doc.size, trailing.length)
  assert.match(doc.warnings.join(' '), /trailing.*sanitized.*review/i)
  await writeFile(file.path, original.subarray(0, original.length - 100))
  const { documents: [truncated] } = await extract(file)
  assert.equal(truncated.text, '')
  assert.equal(truncated.digest, createHash('sha256').update(await readFile(file.path)).digest('hex'))
  assert.match(truncated.warnings.join(' '), /OCR failed.*review/i)
})

test('real libvips environment blocks native VIPS input while generated tiled TIFF stays compatible', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,os,shutil,sys,tempfile
from pathlib import Path
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
vips=os.environ.get('OPENTIN_GST_VIPS') or shutil.which('vips') or 'vips'
thumbnail=os.environ.get('OPENTIN_GST_VIPSTHUMBNAIL') or shutil.which('vipsthumbnail') or 'vipsthumbnail'
with tempfile.TemporaryDirectory() as directory:
 source=Path(directory)/'original.png';image=Image.new('RGB',(320,160),'white');image.save(source);image.close()
 native=Path(directory)/'blocked-native.v'
 m.run_local([vips,'pngload',str(source),str(native),'--access=sequential','--fail-on=warning'],private_directory=directory)
 try:m.run_local([thumbnail,str(native),'--size','32','--no-rotate','--output',str(Path(directory)/'blocked.png')],private_directory=directory)
 except ValueError:pass
 else:raise AssertionError('real libvips must inherit VIPS_BLOCK_UNTRUSTED; wrapper omitted the security environment')
 data=Image.new('RGB',(4000,3000),'white');stream=io.BytesIO();data.save(stream,format='PNG');data.close()
 result=m.streamed_ocr_image(stream.getvalue(),'PNG',4000,3000,directory)
 assert result.is_file()
 intermediate=Path(directory)/'ocr-stream.tif'
 with Image.open(intermediate) as saved:
  assert saved.format=='TIFF' and saved.size==(4000,3000)
  assert saved.tag_v2[259]==1 and saved.tag_v2[322]==128 and saved.tag_v2[323]==128
 assert intermediate.stat().st_mode&0o777==0o600
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Real native strict environment and generated TIFF are compatible')
})

test('tiled TIFF intermediate capacity includes edge tile padding without accepting one byte beyond its bound', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,os,sys,tempfile
from pathlib import Path
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
os.environ['OPENTIN_GST_VIPS']='synthetic-vips';os.environ['OPENTIN_GST_VIPSTHUMBNAIL']='synthetic-vipsthumbnail'
width=height=5000
limit=((width+127)//128*128)*((height+127)//128*128)*8+1024*1024
assert limit>25_000_000*8+1024*1024
image=Image.new('RGB',(width,height),'white');stream=io.BytesIO();image.save(stream,format='PNG');image.close();data=stream.getvalue()
for overflow in [0,1]:
 with tempfile.TemporaryDirectory() as directory:
  thumb_calls=[]
  def local(args,**kwargs):
   if args[0]=='synthetic-vips':
    assert args[3].endswith('ocr-stream.tif[compression=none,tile,tile-width=128,tile-height=128,strip]')
    native=Path(args[3].split('[',1)[0])
    with native.open('wb') as output:output.truncate(limit+overflow)
   else:
    thumb_calls.append(args)
    output=Path(args[args.index('--output')+1][:-7]);raster=Image.new('RGB',(2800,2800),'white');raster.save(output,format='PNG');raster.close()
   return b''
  m.run_local=local
  if overflow:
   try:m.streamed_ocr_image(data,'PNG',width,height,directory)
   except ValueError:pass
   else:raise AssertionError('oversized padded intermediate must fail')
   assert not thumb_calls
  else:
   assert m.streamed_ocr_image(data,'PNG',width,height,directory).is_file()
   assert len(thumb_calls)==1
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Native intermediate cap includes tile padding and remains strict')
})

test('native preprocessing children use private scratch permissions and bounded libvips settings', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,json,sys,tempfile
from pathlib import Path
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
with tempfile.TemporaryDirectory() as directory:
 raw=m.run_local([sys.executable,'-c',"import json,os;from pathlib import Path;p=Path(os.environ['TMPDIR'])/'native-permission-probe';p.write_text('synthetic');print(json.dumps({'directory':str(p.parent),'mode':p.stat().st_mode&0o777,'env':{k:os.environ.get(k) for k in ['VIPS_CONCURRENCY','VIPS_DISC_THRESHOLD','VIPS_BLOCK_UNTRUSTED']}}))"],private_directory=directory)
 value=json.loads(raw)
 assert value['directory']==directory and value['mode']==0o600
 assert value['env']=={'VIPS_CONCURRENCY':'1','VIPS_DISC_THRESHOLD':'1m','VIPS_BLOCK_UNTRUSTED':'1'}
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Native child settings are bounded and scratch is private')
})

test('large-image preprocessing failures and invalid output cannot fall back to full-resolution Pillow or reach OCR', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,os,sys,tempfile
from pathlib import Path
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
image=Image.new('RGB',(4000,3000),'white');stream=io.BytesIO();image.save(stream,format='PNG');image.close();raw=stream.getvalue()
os.environ['OPENTIN_GST_VIPS']='synthetic-vips';os.environ['OPENTIN_GST_VIPSTHUMBNAIL']='synthetic-vipsthumbnail'
original_load=Image.Image.load
def bounded_load(self,*args,**kwargs):
 assert self.width*self.height<=8_000_000,'failure must not fall back to full-resolution pixels'
 return original_load(self,*args,**kwargs)
Image.Image.load=bounded_load
for failure in ['missing','native-failed','native-oversized','output-oversized','output-dimensions','output-symlink','output-directory','output-format','output-crc']:
 with tempfile.TemporaryDirectory() as directory:
  calls=[]
  attempts=[]
  def local(args,**kwargs):
   attempts.append(args[0])
   assert kwargs.get('private_directory')==directory
   if args[0]=='synthetic-vips':
    assert args[1]=='pngload' and '--access=sequential' in args and '--fail-on=warning' in args
    assert '--vips-cache-max=0' in args and '--vips-cache-max-memory=4194304' in args
    assert '--vips-concurrency=1' in args and '--vips-disc-threshold=1m' in args
    if failure=='missing':raise FileNotFoundError()
    if failure=='native-failed':raise ValueError()
    native=Path(args[3].split('[',1)[0]);native.write_bytes(b'SYNTHETIC NATIVE INTERMEDIATE')
    if failure=='native-oversized':
     with native.open('wb') as f:f.truncate(25_000_000*8+1024*1024+1)
    return b''
   if args[0]=='synthetic-vipsthumbnail':
    assert '--no-rotate' in args and '--size' in args
    encoded=args[args.index('--output')+1];assert encoded.endswith('[strip]')
    target=Path(encoded[:-7])
    if failure=='output-oversized':
     with target.open('wb') as f:f.truncate(32*1024*1024+1)
    elif failure=='output-dimensions':
     import struct,zlib
     def chunk(kind,value):return struct.pack('>I',len(value))+kind+value+struct.pack('>I',zlib.crc32(kind+value)&0xffffffff)
     target.write_bytes(b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',3001,3000,8,2,0,0,0))+chunk(b'IDAT',b'never decoded')+chunk(b'IEND',b''))
    elif failure=='output-symlink':target.symlink_to(Path(directory)/'ocr-source.png')
    elif failure=='output-directory':target.mkdir()
    else:
     output=Image.new('RGB',(32,32),'white');output.save(target,format='JPEG' if failure=='output-format' else 'PNG');output.close()
     if failure=='output-crc':
      corrupt=bytearray(target.read_bytes());index=corrupt.index(b'IDAT');length=int.from_bytes(corrupt[index-4:index],'big');corrupt[index+4+length]^=1;target.write_bytes(corrupt)
    return b''
   calls.append(args);raise AssertionError('invalid preprocessing output cannot reach OCR')
  m.run_local=local
  doc={'warnings':[]}
  assert m.ocr_image(raw,doc,directory,expected_format='PNG')==''
  assert not calls and any('requires review' in warning for warning in doc['warnings'])
  assert attempts==['synthetic-vips']+([] if failure in ['missing','native-failed','native-oversized'] else ['synthetic-vipsthumbnail']),attempts
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Unavailable or invalid native preprocessing stays explicit without fallback')
})

test('alpha CMYK palette animation and supported format mismatches retain sanitized PNG fallback', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,sys,tempfile
from pathlib import Path
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
sources=[]
for format,mode in [('JPEG','CMYK'),('PNG','RGBA'),('PNG','LA'),('PNG','P')]:
 image=Image.new(mode,(320,160))
 stream=io.BytesIO();image.save(stream,format=format);image.close();sources.append((stream.getvalue(),format,False))
first=Image.new('RGB',(320,160),'white');second=Image.new('RGB',(320,160),'black')
stream=io.BytesIO();first.save(stream,format='PNG',save_all=True,append_images=[second],duration=100,loop=0)
sources.append((stream.getvalue(),'PNG',True));first.close();second.close()
image=Image.new('RGB',(320,160),'white');stream=io.BytesIO();image.save(stream,format='JPEG');image.close()
sources.append((stream.getvalue(),'PNG',False))
for data,expected,multiple in sources:
 with tempfile.TemporaryDirectory() as directory:
  doc={'warnings':[]}
  def local(args):
   prepared=Path(args[1]);assert prepared.name=='ocr.png'
   assert prepared.read_bytes()!=data
   with Image.open(prepared) as image:
    assert image.format=='PNG' and image.mode=='RGB' and image.size==(320,160)
    assert getattr(image,'n_frames',1)==1
   return b'SYNTHETIC FALLBACK'
  m.run_local=local
  assert m.ocr_image(data,doc,directory,expected_format=expected)=='SYNTHETIC FALLBACK'
  if multiple:assert any('Multiple image frames' in warning for warning in doc['warnings'])
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Unsafe subtypes retain bounded conversion')
})

test('PDF OCR reuses its already-private rendered PNG path', async t => {
  const file = await fixture(t, 'rendered.pdf')
  generate(file.path, imageSource + String.raw`
import sys
from reportlab.pdfgen import canvas
from reportlab.lib.utils import ImageReader
c=canvas.Canvas(sys.argv[1],pagesize=(600,300));c.drawImage(ImageReader(image),20,100,width=560,height=140);c.save()
`)
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,sys,tempfile
from pathlib import Path
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
original=m.ocr_image
called=[]
def image(source,doc,directory,**kwargs):
 assert isinstance(source,Path) and source.name=='page.png' and source.parent==Path(directory),'rendered PNG must be reused directly'
 called.append(source)
 return original(source,doc,directory,**kwargs)
m.ocr_image=image
with tempfile.TemporaryDirectory() as directory:
 doc={'warnings':[]}
 m.pdf_pages(Path(sys.argv[2]).read_bytes(),doc,directory)
 assert len(called)==1 and doc['pages'][0]['method']=='ocr'
 assert 'SYNTHETIC 2468' in doc['pages'][0]['text']
`, worker, file.path], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'PDF render path is reused')
})

test('corrupt safe-image payloads and native OCR failures remain explicit', async t => {
  const file = await fixture(t, 'native-failed.png')
  generate(file.path, imageSource + "\nimport sys\nimage.save(sys.argv[1],format='PNG')")
  const executable = path.join(file.dir, 'failed-ocr')
  await writeFile(executable, `#!${python}\nimport sys\nsys.exit(2)\n`)
  await chmod(executable, 0o700)
  const previous = process.env.OPENTIN_GST_TESSERACT
  process.env.OPENTIN_GST_TESSERACT = executable
  t.after(() => previous === undefined ? delete process.env.OPENTIN_GST_TESSERACT : process.env.OPENTIN_GST_TESSERACT = previous)
  const { documents: [doc] } = await extract(file)
  assert.equal(doc.text, '')
  assert.match(doc.warnings.join(' '), /OCR failed/i)
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,sys,tempfile
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
sources=[]
for format in ['JPEG','PNG']:
 image=Image.new('RGB',(320,160),'white');stream=io.BytesIO();image.save(stream,format=format);image.close()
 sources.append(stream.getvalue()[:-10])
calls=[]
def forbidden(args):calls.append(args);raise AssertionError('truncated source must not reach native OCR')
m.run_local=forbidden
for data in sources:
 with tempfile.TemporaryDirectory() as directory:
  doc={'warnings':[]}
  assert m.ocr_image(data,doc,directory)==''
  assert any('OCR failed' in warning for warning in doc['warnings'])
assert not calls,'truncated payloads must fail before native processing'
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Corrupt payloads are rejected visibly')
})

test('direct image paths are restricted to regular files in the private worker directory and caps precede OCR', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,struct,sys,tempfile,zlib
from pathlib import Path
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
image=Image.new('RGB',(320,160),'white');out=io.BytesIO();image.save(out,format='PNG');image.close();raw=out.getvalue()
calls=[]
def local(args):calls.append(args);return b'SYNTHETIC PRIVATE'
m.run_local=local
with tempfile.TemporaryDirectory() as outer:
 root=Path(outer)/'job';root.mkdir()
 outside=Path(outer)/'outside.png';outside.write_bytes(raw)
 owned=root/'page.png';owned.write_bytes(raw)
 assert m.ocr_image(owned,{'warnings':[]},str(root))=='SYNTHETIC PRIVATE'
 assert calls[-1][1]==str(owned),'private rendered path must be reused'
 count=len(calls)
 for path in [outside,root/'link.png']:
  if path.name=='link.png':path.symlink_to(outside)
  doc={'warnings':[]}
  assert m.ocr_image(path,doc,str(root))==''
  assert any('OCR failed' in warning for warning in doc['warnings'])
 assert len(calls)==count
 def chunk(kind,payload):return struct.pack('>I',len(payload))+kind+payload+struct.pack('>I',zlib.crc32(kind+payload)&0xffffffff)
 for width,height in [(13000,2),(5001,5000)]:
  data=b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',width,height,8,2,0,0,0))+chunk(b'IDAT',b'invalid but never decoded')+chunk(b'IEND',b'')
  doc={'warnings':[]}
  assert m.ocr_image(data,doc,str(root))==''
  assert any('Image dimension limit' in warning for warning in doc['warnings'])
 oversized=root/'oversized.png'
 with oversized.open('wb') as stream:stream.truncate(32*1024*1024+1)
 doc={'warnings':[]}
 assert m.ocr_image(oversized,doc,str(root))==''
 assert any('Image byte limit' in warning for warning in doc['warnings'])
 assert len(calls)==count
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Only bounded private image paths reach native OCR')
})

test('single-frame APNG metadata transparency and 16-bit PNGs cannot bypass sanitized fallback', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,struct,sys,tempfile,zlib
from pathlib import Path
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
sources=[]
def chunk(kind,payload):return struct.pack('>I',len(payload))+kind+payload+struct.pack('>I',zlib.crc32(kind+payload)&0xffffffff)
image=Image.new('RGB',(320,160),'white')
plain=io.BytesIO();image.save(plain,format='PNG');raw=plain.getvalue()
apng=raw[:33]+chunk(b'acTL',struct.pack('>II',1,0))+chunk(b'fcTL',struct.pack('>IIIIIHHBB',0,320,160,0,0,1,10,0,0))+raw[33:]
with Image.open(io.BytesIO(apng)) as metadata:
 assert metadata.n_frames==1 and metadata.get_format_mimetype()=='image/apng'
sources.append((apng,True))
transparent=io.BytesIO();image.save(transparent,format='PNG',transparency=(255,255,255));sources.append((transparent.getvalue(),False));image.close()
pixels=b''.join(b'\0'+(b'\xff\xff'*3)*320 for _ in range(160))
deep=b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',320,160,16,2,0,0,0))+chunk(b'IDAT',zlib.compress(pixels))+chunk(b'IEND',b'')
sources.append((deep,False))
for data,animated in sources:
 with tempfile.TemporaryDirectory() as directory:
  doc={'warnings':[]}
  def local(args):
   path=Path(args[1]);assert path.name=='ocr.png'
   with Image.open(path) as prepared:
    assert prepared.mode=='RGB' and prepared.size==(320,160)
    assert prepared.get_format_mimetype()=='image/png' and prepared.n_frames==1
   return b'SYNTHETIC SANITIZED'
  m.run_local=local
  assert m.ocr_image(data,doc,directory)=='SYNTHETIC SANITIZED'
  if animated:assert any('Animated image metadata' in warning for warning in doc['warnings'])
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Metadata and high-bit-depth sources use the fallback')
})

test('PNG CRC damage is rejected before native OCR and trailing JPEG bytes use strict fallback', async t => {
  const worker = fileURLToPath(new URL('../server/gst-extract.py', import.meta.url))
  const result = spawnSync(python, ['-c', String.raw`
import importlib.util,io,sys,tempfile
from pathlib import Path
from PIL import Image
spec=importlib.util.spec_from_file_location('gst_extract',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
image=Image.new('RGB',(320,160),'white')
png=io.BytesIO();image.save(png,format='PNG')
damaged=bytearray(png.getvalue());index=damaged.index(b'IDAT')+5;damaged[index]^=1
jpeg=io.BytesIO();image.save(jpeg,format='JPEG');image.close()
calls=[]
def local(args):
 calls.append(args)
 assert Path(args[1]).name=='ocr.png'
 return b'SYNTHETIC STRICT FALLBACK'
m.run_local=local
with tempfile.TemporaryDirectory() as directory:
 doc={'warnings':[]}
 assert m.ocr_image(bytes(damaged),doc,directory)==''
 assert not calls and any('OCR failed' in warning for warning in doc['warnings'])
 assert m.ocr_image(jpeg.getvalue()+b'SYNTHETIC TRAILER',{'warnings':[]},directory)=='SYNTHETIC STRICT FALLBACK'
 assert len(calls)==1
`, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || 'Integrity checks precede native processing')
})
