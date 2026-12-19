"""Render the real ToolView used by 위젯 둘러보기, with isolated example data.

Usage: python3 export-feature-previews.py /path/to/Twigly/MacOS
Copies Swift sources to a temporary render target; never launches the installed app.
Account configuration is excluded. AppStore.isolatedPreview has no runtime IO.
"""
from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import tempfile

native = Path(sys.argv[1]).resolve()
output = Path(__file__).resolve().parent / 'dist/assets/feature-previews'
output.mkdir(parents=True, exist_ok=True)
exporter = r'''
import AppKit
import SwiftUI

enum FeatureSnapshotClock {
    static let now=ISO8601DateFormatter().date(from:"2026-11-25T10:30:00+09:00")!
}

@main
struct FeatureSnapshotExporter {
    @MainActor static func main() throws {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        let now=FeatureSnapshotClock.now
        var manifest:[[String:Any]]=[]
        for ability in Ability.allCases {
            try autoreleasepool {
                let store=AppStore.isolatedPreview(for:ability,now:now)
                store.clock={now}
                let petID=WidgetPreviewData.characterID(for:ability)
                // 일정은 실제 데스크톱 말풍선(TreeView)과 같이 패널 테두리·그림자 없이 그린다.
                let content:AnyView=ability == .schedule
                    ? AnyView(ScheduleView(petID:petID,showsPanelChrome:false))
                    : AnyView(ToolView(petID:petID,ability:ability))
                let view=content
                    .environmentObject(store).environment(\.siteIconLoading,false)
                    .environment(\.colorScheme,.light)
                    .frame(width:290).fixedSize(horizontal:false,vertical:true)
                    .padding(12).background(Color.white)
                    .foregroundColor(Theme.ink).tint(Theme.green)
                let host=NSHostingView(rootView:view)
                host.appearance=NSAppearance(named:.aqua)
                host.frame=NSRect(x:0,y:0,width:314,height:1000)
                host.layoutSubtreeIfNeeded()
                let measured=host.fittingSize
                let height=max(120,ceil(measured.height))
                host.frame=NSRect(x:0,y:0,width:314,height:height)
                let window=NSWindow(contentRect:host.frame,styleMask:.borderless,backing:.buffered,defer:false)
                window.isReleasedWhenClosed=false
                window.contentView=host
                host.layoutSubtreeIfNeeded()
                RunLoop.current.run(until:Date().addingTimeInterval(0.25))
                window.displayIfNeeded()
                host.layoutSubtreeIfNeeded()
                let scale:CGFloat=4
                // Preserve AppKit's native layer scales. Forcing every sublayer to
                // 4× drops symbol-only buttons and native picker chevrons.
                host.needsDisplay=true
                host.displayIfNeeded()
                guard let bitmap=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:Int(314*scale),pixelsHigh:Int(height*scale),bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0) else {fatalError("No bitmap")}
                bitmap.size=NSSize(width:314,height:height)
                host.cacheDisplay(in:host.bounds,to:bitmap)
                guard let data=bitmap.representation(using:.png,properties:[:]) else {fatalError("No PNG")}
                let name=String(format:"feature-%02d@4x.png",ability.rawValue)
                try data.write(to:URL(fileURLWithPath:OUTPUT+"/"+name))
                manifest.append(["id":ability.rawValue,"name":ability.name,"image":name,"width":bitmap.pixelsWide,"height":bitmap.pixelsHigh])
                window.contentView=nil
                window.close()
                print("Rendered \(ability.name): \(bitmap.pixelsWide)×\(bitmap.pixelsHigh)")
            }
        }
        let data=try JSONSerialization.data(withJSONObject:manifest,options:[.prettyPrinted,.sortedKeys])
        try data.write(to:URL(fileURLWithPath:OUTPUT+"/manifest.json"))
    }
}
'''.replace('OUTPUT', json.dumps(str(output)))
def patch(text, old, new):
    if old not in text:
        sys.exit(f'Render patch target not found: {old}')
    return text.replace(old, new, 1)

with tempfile.TemporaryDirectory(prefix='twigly-feature-render-') as scratch:
    scratch=Path(scratch)
    target=scratch/'Sources/DeskForest'
    target.mkdir(parents=True)
    for file in (native/'Sources/DeskForest').glob('*.swift'):
        text=file.read_text()
        if file.name=='App.swift':
            text=text.replace('@main\nstruct TwiglyApp:', 'struct TwiglyApp:', 1)
        if file.name=='Theme.swift':
            # Xcode 앱은 .main 에서 리소스를 찾지만 SwiftPM 렌더 대상은 .module 에 리소스가 있다(공휴일 ics 등).
            text=patch(text, 'static let characterAssets:Bundle = .main', 'static let characterAssets:Bundle = .module')
        if file.name=='ToolView.swift':
            # 휴가 입력 날짜도 미리보기 고정 시각을 기준으로 그린다(렌더한 날짜가 화면에 새지 않도록).
            text=patch(text, '@State private var eventDate=Date()', '@State private var eventDate=FeatureSnapshotClock.now')
            text=patch(text, '@State private var vacationEndDate=Date()', '@State private var vacationEndDate=FeatureSnapshotClock.now')
        if file.name=='WidgetPreview.swift':
            # 앱에서 새로 등록한 할 일은 모두 등록일이 있다. 등록일이 없던 옛 기록용 "등록일 없음" 묶음 대신 오늘 등록한 목록으로 그린다.
            text=patch(text,
                'data.items=[TextItem(title:"보고서 초안 작성",done:true),TextItem(title:"메일 답장하기"),\n                        TextItem(title:"점심 약속 예약"),TextItem(title:"팀 회의 준비")]',
                'data.items=[TextItem(title:"보고서 초안 작성",done:true,createdAt:day(0,hour:9),completedAt:day(0,hour:10)),TextItem(title:"메일 답장하기",createdAt:day(0,hour:9)),\n                        TextItem(title:"점심 약속 예약",createdAt:day(0,hour:9)),TextItem(title:"팀 회의 준비",createdAt:day(0,hour:9))]')
        if file.name=='ScheduleView.swift':
            # 둘러보기 전용 "샘플 · " 접두어를 빼서 실제 데스크톱 말풍선 문구와 같게 렌더링한다.
            text=patch(text, '(store.isIsolatedPreview ? "샘플 · ":"")+', '')
        (target/file.name).write_text(text)
    shutil.copytree(native/'Sources/DeskForest/Resources', target/'Resources', ignore=shutil.ignore_patterns('AuthConfiguration.plist'))
    (target/'FeatureSnapshotExporter.swift').write_text(exporter)
    (scratch/'Package.swift').write_text('''// swift-tools-version: 5.9
import PackageDescription
let package=Package(name:"DeskForest",platforms:[.macOS("26.0")],products:[.executable(name:"FeatureSnapshot",targets:["DeskForest"])],targets:[.executableTarget(name:"DeskForest",resources:[.process("Resources")])])
''')
    environment=dict(os.environ, DEVELOPER_DIR='/Applications/Xcode.app/Contents/Developer', SDKROOT='/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk', CLANG_MODULE_CACHE_PATH=str(scratch/'clang-cache'))
    subprocess.run(['swift','build','--package-path',str(scratch),'--configuration','debug','--jobs','2','--product','FeatureSnapshot','--disable-sandbox','--cache-path',str(scratch/'cache'),'--config-path',str(scratch/'config'),'--security-path',str(scratch/'security')],check=True,env=environment)
    subprocess.run([str(scratch/'.build/debug/FeatureSnapshot')],check=True,env=environment)
