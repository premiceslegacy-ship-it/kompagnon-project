"""Bound the PDF decoder's CPU and regular file output before exec."""
import os
import resource
import shutil
import sys
if __name__=='__main__':
    exe=shutil.which('pdftotext')
    if not exe: sys.exit(1)
    resource.setrlimit(resource.RLIMIT_CPU,(12,13))
    resource.setrlimit(resource.RLIMIT_FSIZE,(160001,160001))
    os.execve(exe,[exe,'-enc','UTF-8','-layout',sys.argv[1],sys.argv[2]],{'PATH':os.defpath,'LANG':'C','HOME':os.path.dirname(sys.argv[1])})
