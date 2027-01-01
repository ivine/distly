import plistlib
import sys
import zipfile

# 用法: python3 make_ipa.py <out.ipa> <bundleId> <version> <build> <name> [marker] [omitField]
out, bundle_id, version, build, name = sys.argv[1:6]
marker = sys.argv[6] if len(sys.argv) > 6 else 'a'
omit = sys.argv[7] if len(sys.argv) > 7 else ''

plist = {
    'CFBundleIdentifier': bundle_id,
    'CFBundleName': name,
    'CFBundleDisplayName': name,
    'CFBundleShortVersionString': version,
    'CFBundleVersion': build,
    'MinimumOSVersion': '15.0',
    'CFBundleIconFiles': ['AppIcon60x60'],
}
if omit == 'build':
    del plist['CFBundleVersion']
elif omit == 'version':
    del plist['CFBundleShortVersionString']
elif omit == 'bundleId':
    del plist['CFBundleIdentifier']

# 1x1 PNG
png = bytes.fromhex('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082')

with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    app_dir = 'Payload/' + name.replace(' ', '') + '.app/'
    z.writestr(app_dir + 'Info.plist', plistlib.dumps(plist, fmt=plistlib.FMT_BINARY))
    z.writestr(app_dir + 'AppIcon60x60@2x.png', png)
    z.writestr(app_dir + 'marker.txt', marker.encode('utf-8'))
