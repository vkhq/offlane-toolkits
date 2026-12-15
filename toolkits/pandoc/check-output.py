# SPDX-License-Identifier: GPL-3.0-or-later
# Checks that a document pandoc wrote opens as its format says, and holds
# the text it should, with nothing but Python's own zip and XML readers:
#
#   python3 -I check-output.py <format> <file> '<phrases as JSON>'
#
# Formats: markdown, html, rtf, docx, odt, epub. Prints what it checked;
# exits 1, saying why, when the file doesn't open or a phrase is missing.
import html.parser
import json
import re
import sys
import zipfile
import xml.etree.ElementTree as ET


def fail(why):
    print(f'✗ {why}')
    sys.exit(1)


def words(text):
    """Text as compared: one space between words."""
    return re.sub(r'\s+', ' ', text).strip()


def xml_text(data, name):
    """All the text in an XML document, or a failure if it isn't XML."""
    try:
        root = ET.fromstring(data)
    except ET.ParseError as error:
        fail(f'{name} is not well-formed XML: {error}')
    return ' '.join(root.itertext())


def open_zip(path):
    try:
        z = zipfile.ZipFile(path)
    except zipfile.BadZipFile as error:
        fail(f'not a zip file: {error}')
    bad = z.testzip()
    if bad:
        fail(f'{bad} is damaged in the zip')
    return z


def parse_every_xml(z, pattern):
    """Parses every member whose name matches; returns their text by name."""
    texts = {}
    for name in z.namelist():
        if re.search(pattern, name):
            texts[name] = xml_text(z.read(name), name)
    return texts


def mimetype_first(z, expected):
    """OpenDocument and EPUB: a first member "mimetype", stored, naming the type."""
    first = z.infolist()[0]
    if first.filename != 'mimetype' or first.compress_type != zipfile.ZIP_STORED:
        fail('its first member is not an uncompressed "mimetype"')
    if z.read('mimetype').decode() != expected:
        fail(f'its mimetype is not {expected}')


def docx(path):
    z = open_zip(path)
    for need in ['[Content_Types].xml', '_rels/.rels', 'word/document.xml']:
        if need not in z.namelist():
            fail(f'it has no {need}')
    texts = parse_every_xml(z, r'\.(xml|rels)$')
    return texts['word/document.xml'], f'{len(texts)} XML parts'


def odt(path):
    z = open_zip(path)
    mimetype_first(z, 'application/vnd.oasis.opendocument.text')
    for need in ['META-INF/manifest.xml', 'content.xml', 'styles.xml']:
        if need not in z.namelist():
            fail(f'it has no {need}')
    texts = parse_every_xml(z, r'\.xml$')
    manifest = ET.fromstring(z.read('META-INF/manifest.xml'))
    ns = '{urn:oasis:names:tc:opendocument:xmlns:manifest:1.0}'
    for entry in manifest.iter(f'{ns}file-entry'):
        where = entry.get(f'{ns}full-path')
        if where not in ('/',) and not where.endswith('/') and where not in z.namelist():
            fail(f'its manifest names {where}, which is missing')
    return texts['content.xml'], f'{len(texts)} XML parts, manifest complete'


def epub(path):
    z = open_zip(path)
    mimetype_first(z, 'application/epub+zip')
    container = ET.fromstring(z.read('META-INF/container.xml'))
    rootfile = container.find('.//{urn:oasis:names:tc:opendocument:xmlns:container}rootfile')
    if rootfile is None:
        fail('its container names no package')
    opf_name = rootfile.get('full-path')
    opf = ET.fromstring(z.read(opf_name))
    base = opf_name.rsplit('/', 1)[0] + '/' if '/' in opf_name else ''
    ns = '{http://www.idpf.org/2007/opf}'
    items = {i.get('id'): base + i.get('href') for i in opf.iter(f'{ns}item')}
    for name in items.values():
        if name not in z.namelist():
            fail(f'its package names {name}, which is missing')
    spine = [items[r.get('idref')] for r in opf.iter(f'{ns}itemref')]
    if not spine:
        fail('its spine is empty')
    text = ' '.join(xml_text(z.read(name), name) for name in spine)
    return text, f'{len(items)} items, {len(spine)} in its spine, every XHTML page well-formed'


class Text(html.parser.HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts, self.open, self.skip = [], [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'):
            self.skip += 1

    def handle_endtag(self, tag):
        if tag in ('script', 'style'):
            self.skip -= 1

    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data)


def html_doc(path):
    data = open(path, encoding='utf-8').read()
    for need in ['<!DOCTYPE html>', '<html', '<head>', '<body>', '</body>', '</html>', 'charset="utf-8"']:
        if need not in data:
            fail(f'it has no {need}')
    parser = Text()
    parser.feed(data)
    parser.close()
    return ' '.join(parser.parts), 'a whole HTML page, in UTF-8'


def rtf(path):
    data = open(path, encoding='ascii').read()
    if not data.startswith('{\\rtf1'):
        fail('it does not start with {\\rtf1')
    depth = 0
    i = 0
    while i < len(data):
        c = data[i]
        if c == '\\':
            i += 2
            continue
        depth += {'{': 1, '}': -1}.get(c, 0)
        if depth < 0:
            fail('its braces close more groups than they open')
        i += 1
    if depth != 0:
        fail('its groups are not all closed')
    # Its text: \uN as the character, control words and groups' markup out.
    text = re.sub(r'\\u(-?\d+)\??', lambda m: chr(int(m.group(1)) % 65536), data)
    text = re.sub(r"\\'[0-9a-f]{2}", ' ', text)
    text = re.sub(r'\\[a-z]+-?\d* ?', ' ', text)
    text = re.sub(r'[{}\\]', ' ', text)
    return text, 'RTF, every group closed'


def markdown(path):
    return open(path, encoding='utf-8').read(), 'UTF-8 text'


def main():
    kind, path, phrases = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
    read = {'docx': docx, 'odt': odt, 'epub': epub, 'html': html_doc, 'rtf': rtf, 'markdown': markdown}[kind]
    text, how = read(path)
    text = words(text)
    for phrase in phrases:
        if words(phrase) not in text:
            fail(f'“{phrase}” is not in it')
    print(f'✓ opens as {kind} ({how}), with all {len(phrases)} phrases')


main()
