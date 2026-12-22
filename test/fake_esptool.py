import sys
import time

args = sys.argv[1:]
print('esptool v5.3.0-fake')
if args[:1] == ['version']:
    sys.exit(0)
if 'flash-id' in args:
    print('Connecting...')
    print('Chip is ESP32-S3 (QFN56) (revision v0.2)')
    print('Crystal is 40MHz')
    sys.exit(0)
if 'erase-flash' in args:
    print('Erasing flash (this may take a while)...')
    print('Chip erase completed successfully')
    sys.exit(0)
if 'write-flash' in args:
    print('Connecting...')
    for percent in range(0, 101, 25):
        sys.stdout.write(f'\rWriting at 0x00010000... ({percent} %)')
        sys.stdout.flush()
        time.sleep(0.02)
    print('\nWrote 1024 bytes')
    print('Hash of data verified.')
    sys.exit(0)
print('unexpected command', args, file=sys.stderr)
sys.exit(1)
