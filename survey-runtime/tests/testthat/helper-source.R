# When the tests are run straight from the source tree
# (testthat::test_dir("survey-runtime/tests/testthat")), source the package
# files that the tests need. Under R CMD check the installed package is used.
local({
  r_dir <- normalizePath(file.path(testthat::test_path(), "..", "..", "R"),
                         mustWork = FALSE)
  if (dir.exists(r_dir) && !"nomadforms" %in% loadedNamespaces()) {
    for (f in c("safe_expr.R", "skip_logic.R", "validation.R", "codebook.R")) {
      sys.source(file.path(r_dir, f), envir = globalenv())
    }
  }
})

# The pre-fix implementation, kept verbatim for parity testing only.
# Never call it on untrusted input outside the sandboxed tests below.
legacy_skip_logic <- function(condition, responses, default = TRUE) {
  tryCatch({
    if (is.function(condition)) {
      result <- condition(responses)
    } else if (is.language(condition)) {
      result <- eval(condition, envir = responses)
    } else if (is.character(condition)) {
      result <- eval(parse(text = condition), envir = responses)
    } else {
      result <- condition
    }
    return(isTRUE(result))
  }, error = function(e) {
    return(default)
  })
}

quiet <- function(expr) suppressWarnings(expr)
