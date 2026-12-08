// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "SproutKit",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(name: "SproutProtocol", targets: ["SproutProtocol"]),
        .library(name: "SproutRuntime", targets: ["SproutRuntime"]),
        .library(name: "SproutWebView", targets: ["SproutWebView"]),
        .library(name: "SproutSwiftUI", targets: ["SproutSwiftUI"]),
    ],
    targets: [
        .target(
            name: "CSproutQuickJS",
            path: "../../packages/quickjs-native",
            exclude: [
                "jni",
                "tests",
                "Makefile",
                "CMakeLists.txt",
                "package.json",
                "dist",
            ],
            sources: ["src/sprout_qjs_core.c"],
            publicHeadersPath: "include",
            cSettings: [
                .headerSearchPath("include"),
            ]
        ),
        .target(
            name: "SproutProtocol",
            dependencies: []
        ),
        .target(
            name: "SproutRuntime",
            dependencies: ["SproutProtocol", "CSproutQuickJS"]
        ),
        .target(
            name: "SproutWebView",
            dependencies: ["SproutProtocol", "SproutRuntime"]
        ),
        .target(
            name: "SproutSwiftUI",
            dependencies: ["SproutProtocol", "SproutRuntime", "SproutWebView"]
        ),
        .testTarget(
            name: "SproutProtocolTests",
            dependencies: ["SproutProtocol"]
        ),
    ]
)
