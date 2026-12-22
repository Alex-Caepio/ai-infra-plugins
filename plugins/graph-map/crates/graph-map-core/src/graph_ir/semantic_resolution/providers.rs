//! Language-server registry. Each adapter is optional and executable discovery
//! uses the user's PATH plus the Graph Map tool directory.
use super::*;

pub(super) struct Provider {
    pub name: &'static str,
    pub servers: &'static [&'static str],
    pub markers: &'static [&'static str],
    pub cold_start: u64,
}

pub(super) const PROVIDERS: &[Provider] = &[
    Provider {
        name: "rust",
        servers: &["rust-analyzer"],
        markers: &["Cargo.toml", "rust-project.json"],
        cold_start: 5,
    },
    Provider {
        name: "go",
        servers: &["gopls"],
        markers: &["go.mod", "go.work"],
        cold_start: 5,
    },
    Provider {
        name: "clang",
        servers: &["clangd"],
        markers: &[
            "compile_commands.json",
            "compile_flags.txt",
            "CMakeLists.txt",
        ],
        cold_start: 3,
    },
    Provider {
        name: "php",
        servers: &["phpactor", "intelephense"],
        markers: &["composer.json"],
        cold_start: 8,
    },
    Provider {
        name: "typescript",
        servers: &["typescript-language-server", "vtsls"],
        markers: &["tsconfig.json", "jsconfig.json", "package.json"],
        cold_start: 8,
    },
    Provider {
        name: "python",
        servers: &["basedpyright-langserver", "pyright-langserver", "pylsp"],
        markers: &[
            "pyrightconfig.json",
            "pyproject.toml",
            "setup.py",
            "setup.cfg",
            "requirements.txt",
        ],
        cold_start: 8,
    },
    Provider {
        name: "java",
        servers: &["jdtls"],
        markers: &[
            "pom.xml",
            "build.gradle",
            "build.gradle.kts",
            "settings.gradle",
            "settings.gradle.kts",
            ".project",
        ],
        cold_start: 18,
    },
    Provider {
        name: "csharp",
        servers: &["csharp-ls", "omnisharp"],
        markers: &[
            "global.json",
            "Directory.Build.props",
            "Directory.Build.targets",
        ],
        cold_start: 15,
    },
    Provider {
        name: "ruby",
        servers: &["ruby-lsp", "solargraph"],
        markers: &["Gemfile", ".ruby-version"],
        cold_start: 10,
    },
    Provider {
        name: "kotlin",
        servers: &["kotlin-language-server", "kotlin-lsp"],
        markers: &[
            "settings.gradle",
            "settings.gradle.kts",
            "build.gradle",
            "build.gradle.kts",
            "pom.xml",
            "workspace.json",
        ],
        cold_start: 25,
    },
    Provider {
        name: "swift",
        servers: &["sourcekit-lsp"],
        markers: &["Package.swift", "buildServer.json", "compile_commands.json"],
        cold_start: 18,
    },
    Provider {
        name: "scala",
        servers: &["metals"],
        markers: &[
            "build.sbt",
            "project/build.properties",
            "project.scala",
            ".scala-build",
            ".bsp",
        ],
        cold_start: 25,
    },
];

pub(super) fn provider(language: &str) -> Option<&'static Provider> {
    let name = match language {
        "c" | "cpp" => "clang",
        "php" | "blade" => "php",
        "typescript" | "tsx" | "javascript" => "typescript",
        other => other,
    };
    PROVIDERS.iter().find(|provider| provider.name == name)
}

pub(super) fn language_id(language: &str, path: &str) -> &'static str {
    match language {
        "blade" | "php" => "php",
        "tsx" => "typescriptreact",
        "javascript" if path.ends_with(".jsx") => "javascriptreact",
        "javascript" => "javascript",
        "typescript" => "typescript",
        "python" => "python",
        "java" => "java",
        "csharp" => "csharp",
        "ruby" => "ruby",
        "kotlin" => "kotlin",
        "swift" => "swift",
        "scala" => "scala",
        "rust" => "rust",
        "go" => "go",
        "c" => "c",
        _ => "cpp",
    }
}

pub(super) fn available(language: &str) -> bool {
    provider(language).is_some_and(|provider| {
        provider
            .servers
            .iter()
            .any(|name| find_tool(name).is_some())
            || provider.name == "clang"
                && (find_tool("clang").is_some() || find_tool("clang++").is_some())
    })
}

pub(super) fn workspace(root: &Path, file: &Path, provider: &Provider) -> PathBuf {
    let mut found = None;
    for dir in file
        .ancestors()
        .skip(1)
        .take_while(|dir| dir.starts_with(root))
    {
        let marker = provider
            .markers
            .iter()
            .any(|marker| dir.join(marker).exists());
        let project_file = if matches!(provider.name, "csharp" | "ruby") {
            fs::read_dir(dir)
                .ok()
                .into_iter()
                .flatten()
                .flatten()
                .any(|entry| {
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    if provider.name == "csharp" {
                        name.ends_with(".csproj")
                            || name.ends_with(".sln")
                            || name.ends_with(".slnx")
                    } else {
                        name.ends_with(".gemspec")
                    }
                })
        } else {
            false
        };
        if marker || project_file {
            found = Some(dir.to_path_buf());
        }
    }
    found.unwrap_or_else(|| root.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn providers_cover_every_ast_language_and_use_correct_lsp_ids() {
        for path in [
            "a.php",
            "a.blade.php",
            "a.rs",
            "a.ts",
            "a.tsx",
            "a.js",
            "a.jsx",
            "a.py",
            "a.go",
            "a.java",
            "a.cs",
            "a.rb",
            "a.kt",
            "a.swift",
            "a.scala",
            "a.c",
            "a.hpp",
        ] {
            let grammar = crate::graph_ast::AstGrammar::from_rel_path(path).unwrap();
            assert!(provider(grammar.label()).is_some(), "{path}");
        }
        assert_eq!(language_id("tsx", "a.tsx"), "typescriptreact");
        assert_eq!(language_id("javascript", "a.jsx"), "javascriptreact");
        assert_eq!(language_id("blade", "a.blade.php"), "php");
    }
}
