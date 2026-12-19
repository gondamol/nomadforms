#' Safe Expression Evaluation
#'
#' A small whitelisting interpreter for skip-logic and validation conditions.
#'
#' Survey conditions such as `"age >= 18 & consent == 'yes'"` used to be run
#' with `eval(parse(text = condition))`, which executes arbitrary R code
#' (`system()`, `file.remove()`, `assign()`, ...). Once survey definitions come
#' from a builder, a codebook import or the database, that is a code-injection
#' path.
#'
#' This module replaces it. R's parser is used only to build a syntax tree
#' (parsing never evaluates anything); the tree is then checked against a
#' whitelist and walked by a hand-written interpreter. Nothing is ever passed
#' to `eval()`.
#'
#' Supported grammar (R syntax and precedence):
#' \itemize{
#'   \item literals: numbers, strings, `TRUE`/`FALSE`/`T`/`F`, `NA`, `NULL`,
#'     `Inf`, `NaN`
#'   \item response references by name (plain or backtick-quoted)
#'   \item comparison: `==`, `!=`, `<`, `<=`, `>`, `>=`, `%in%`
#'   \item logic: `!`, `&`, `|`, `&&`, `||`
#'   \item arithmetic: unary `-`/`+`, `+`, `-`, `*`, `/`
#'   \item parentheses
#'   \item whitelisted functions: see `nf_expression_functions()`
#' }
#' Everything else (assignment, `$`, `[`, `::`, `function`, `{`, `if`,
#' formulas, any other function call, multiple statements) is rejected with an
#' error before anything is evaluated.
#'
#' @name safe_expr
NULL

.nf_expr_max_chars <- 2000L
.nf_expr_max_depth <- 64L

.nf_expr_binary_ops <- c(
  "==", "!=", "<", "<=", ">", ">=", "%in%",
  "&", "|",
  "+", "-", "*", "/"
)

.nf_expr_functions <- c(
  "c", "is.na", "is.null", "length", "nchar",
  "any", "all", "sum", "min", "max", "abs",
  "as.numeric", "as.integer", "as.character",
  "tolower", "toupper", "trimws"
)

# Names that R would otherwise find in the base environment. They are only
# used when no response with the same name exists (responses shadow them,
# exactly as with the old eval(envir = responses)).
.nf_expr_constants <- list(T = TRUE, F = FALSE, "Inf" = Inf, "NaN" = NaN)


#' Functions Allowed in Survey Expressions
#'
#' @return Character vector of function names callable from a condition string
#' @export
nf_expression_functions <- function() {
  .nf_expr_functions
}


#' Parse a Survey Condition Safely
#'
#' Parses a condition string into a syntax tree and verifies that it only uses
#' the supported grammar. Does not evaluate anything.
#'
#' @param text A single condition string, e.g. `"age >= 18"`
#' @return The validated R language object
#' @export
nf_parse_expression <- function(text) {
  if (!is.character(text) || length(text) != 1L || is.na(text)) {
    stop("Condition must be a single, non-missing string", call. = FALSE)
  }
  if (nchar(text, type = "chars") > .nf_expr_max_chars) {
    stop(sprintf("Condition is longer than %d characters", .nf_expr_max_chars),
         call. = FALSE)
  }

  # parse() only builds the syntax tree; it never runs code.
  exprs <- parse(text = text, keep.source = FALSE)
  if (length(exprs) != 1L) {
    stop("Condition must contain exactly one expression", call. = FALSE)
  }

  expr <- exprs[[1L]]
  nf_validate_expression(expr)
  expr
}


#' Validate a Condition Syntax Tree
#'
#' Throws an error if the expression uses anything outside the supported
#' grammar.
#'
#' @param expr R language object, symbol or constant
#' @return `invisible(TRUE)` when valid
#' @export
nf_validate_expression <- function(expr) {
  .nf_validate_node(expr, depth = 0L)
  invisible(TRUE)
}


.nf_validate_node <- function(node, depth) {
  if (depth > .nf_expr_max_depth) {
    stop("Condition is nested too deeply", call. = FALSE)
  }

  if (is.null(node)) {
    return(invisible(TRUE))
  }

  if (is.symbol(node)) {
    name <- as.character(node)
    if (identical(name, "")) {
      stop("Empty argument in condition", call. = FALSE)
    }
    if (grepl("^\\.\\.(\\.|[0-9]+)$", name)) {
      stop("'...' is not allowed in a condition", call. = FALSE)
    }
    return(invisible(TRUE))
  }

  if (is.atomic(node)) {
    if (!(is.logical(node) || is.numeric(node) || is.character(node)) ||
          length(node) != 1L) {
      stop("Unsupported literal in condition", call. = FALSE)
    }
    return(invisible(TRUE))
  }

  if (!is.call(node)) {
    stop("Unsupported element in condition", call. = FALSE)
  }

  head <- node[[1L]]
  if (!is.symbol(head)) {
    stop("Unsupported call in condition", call. = FALSE)
  }
  op <- as.character(head)
  args <- as.list(node)[-1L]
  arg_names <- names(args)
  has_names <- !is.null(arg_names) && any(nzchar(arg_names))
  n <- length(args)

  ok <- FALSE
  if (op == "(") {
    ok <- n == 1L && !has_names
  } else if (op == "!") {
    ok <- n == 1L && !has_names
  } else if (op %in% c("&&", "||")) {
    ok <- n == 2L && !has_names
  } else if (op %in% c("-", "+")) {
    ok <- n %in% c(1L, 2L) && !has_names
  } else if (op %in% .nf_expr_binary_ops) {
    ok <- n == 2L && !has_names
  } else if (op %in% .nf_expr_functions) {
    ok <- TRUE
  }

  if (!ok) {
    stop(sprintf("Unsupported operation in condition: '%s'", op), call. = FALSE)
  }

  for (arg in args) {
    .nf_validate_node(arg, depth + 1L)
  }
  invisible(TRUE)
}


#' Evaluate a Survey Condition Safely
#'
#' Evaluates a condition against a set of responses without calling `eval()`.
#'
#' @param condition A condition string, or an R language object (e.g. from
#'   `quote()`), which is checked against the same whitelist
#' @param responses Named list (or environment) of responses
#' @return The value of the expression
#' @export
nf_eval_expression <- function(condition, responses) {
  if (is.character(condition)) {
    expr <- nf_parse_expression(condition)
  } else {
    expr <- condition
    if (is.expression(expr)) {
      if (length(expr) != 1L) {
        stop("Condition must contain exactly one expression", call. = FALSE)
      }
      expr <- expr[[1L]]
    }
    nf_validate_expression(expr)
  }

  .nf_eval_node(expr, responses)
}


.nf_lookup <- function(name, data) {
  if (is.environment(data)) {
    if (exists(name, envir = data, inherits = FALSE)) {
      return(get(name, envir = data, inherits = FALSE))
    }
  } else if (is.list(data) && name %in% names(data)) {
    return(data[[name]])
  }

  if (name %in% names(.nf_expr_constants)) {
    return(.nf_expr_constants[[name]])
  }

  stop(sprintf("object '%s' not found", name), call. = FALSE)
}


.nf_eval_node <- function(node, data) {
  if (is.null(node)) {
    return(NULL)
  }
  if (is.symbol(node)) {
    return(.nf_lookup(as.character(node), data))
  }
  if (is.atomic(node)) {
    return(node)
  }

  op <- as.character(node[[1L]])
  args <- as.list(node)[-1L]

  switch(op,
    "(" = .nf_eval_node(args[[1L]], data),
    "!" = !.nf_eval_node(args[[1L]], data),
    # The right-hand operand is an unevaluated promise, so R's own
    # short-circuiting and length checks apply unchanged.
    "&&" = .nf_eval_node(args[[1L]], data) && .nf_eval_node(args[[2L]], data),
    "||" = .nf_eval_node(args[[1L]], data) || .nf_eval_node(args[[2L]], data),
    {
      fn <- get(op, envir = baseenv(), mode = "function")
      values <- lapply(args, .nf_eval_node, data = data)
      # quote = TRUE: response values are data, never re-evaluated as code
      do.call(fn, values, quote = TRUE)
    }
  )
}
