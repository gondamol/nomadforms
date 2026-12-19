# Parity and safety tests for the skip-logic / validation expression evaluator.

# ---------------------------------------------------------------------------
# Corpus
#
# No form definition in this repo stores a condition string yet (the demo and
# example surveys use none), so the corpus is built from every condition shape
# the repo documents or generates:
#   * the skip-logic helpers and FEATURES.md patterns (equals, in list,
#     contains, greater/less than, AND/OR, hide_if),
#   * conditional_required in nf_validate_cross_field(),
#   * strings produced by parse_redcap_branching() from REDCap branching logic
#     (including the ones it mangles, e.g. ">=" -> ">==").
# ---------------------------------------------------------------------------

redcap_inputs <- c(
  "[sex] = '1'",
  "[consent] = 'yes'",
  "[age] > 17",
  "[age] < 65",
  "[sex] = '2' and [pregnant] = '1'",
  "[age] >= 18",
  "[age] <= 5",
  "[sex] <> '1'",
  "[sex] != '1'"
)

corpus <- c(
  # equals / not equals
  "sex == '1'", "sex == \"2\"", "consent == 'yes'", "consent != 'yes'",
  "consent == 'no'", "age == 30", "age != 30", "'yes' == consent",
  # numeric comparisons
  "age > 17", "age >= 18", "age < 65", "age <= 5", "age > 18.5",
  "income > 1000", "income / household_size > 200", "age * 12 >= 216",
  "age - 18 >= 0", "-age < 0", "+age > 0", "age + 1 > 18",
  # in list / contains (checkbox)
  "sex %in% c('1', '2')", "'water' %in% symptoms", "'fever' %in% symptoms",
  "symptoms %in% c('fever', 'cough')", "any(symptoms %in% c('fever', 'rash'))",
  "all(symptoms %in% c('fever', 'cough', 'water'))", "length(symptoms) > 1",
  "!('rash' %in% symptoms)", "!consent == 'yes'",
  # AND / OR combinations
  "age >= 18 & consent == 'yes'", "age >= 18 && consent == 'yes'",
  "age < 18 | consent == 'no'", "age < 18 || consent == 'no'",
  "(age >= 18 & sex == '2') | pregnant == '1'",
  "sex == '2' & pregnant == '1'", "!(age < 18) & !is.na(age)",
  "consent == 'yes' && (age > 60 || 'fever' %in% symptoms)",
  # missing / NA handling
  "is.na(pregnant)", "!is.na(age)", "is.null(missing_q)", "is.na(age)",
  "pregnant == '1'", "missing_q == 'x'", "nchar(name) > 0", "nchar(name) == 0",
  "trimws(tolower(name)) == 'jane'", "toupper(consent) == 'YES'",
  "as.numeric(age_text) >= 18", "as.integer(age_text) == 21",
  "as.character(age) == '30'", "sum(c(age, 1)) > 30", "abs(age - 40) < 15",
  "min(age, 100) == age", "max(age, 0) > 0",
  # literals and constants
  "TRUE", "FALSE", "T", "F", "NA", "NULL", "1", "0", "'yes'", "Inf > age",
  "age < Inf", "is.na(NaN)", "`age` > 17", "c(TRUE, FALSE)",
  # erroring or non-logical conditions (both must fall back to `default`)
  "age == ", "age >== 18", "nosuch_q > 1", "symptoms == 'fever' && TRUE",
  "is.na()", "nchar()",
  # REDCap conversions
  vapply(redcap_inputs, parse_redcap_branching, character(1), USE.NAMES = FALSE)
)

response_sets <- list(
  adult_yes = list(sex = "2", consent = "yes", age = 30, income = 5000,
                   household_size = 4, symptoms = c("fever", "cough"),
                   pregnant = "1", name = " Jane ", age_text = "21"),
  child_no = list(sex = "1", consent = "no", age = 10, income = 0,
                  household_size = 3, symptoms = character(0),
                  pregnant = NA, name = "", age_text = "10"),
  sparse = list(age = 70),
  na_heavy = list(sex = NA, consent = NA_character_, age = NA_real_,
                  income = NA, household_size = NA, symptoms = NA,
                  pregnant = NA, name = NA_character_, age_text = NA),
  strings = list(sex = "1", consent = "YES", age = "30", income = "1000",
                 household_size = "2", symptoms = "water", pregnant = "0",
                 name = "jane", age_text = "abc"),
  empty = list()
)

test_that("new evaluator matches the old eval(parse()) on the whole corpus", {
  mismatches <- character()
  checked <- 0L
  for (set_name in names(response_sets)) {
    responses <- response_sets[[set_name]]
    for (expr in corpus) {
      for (default in c(TRUE, FALSE)) {
        old <- quiet(legacy_skip_logic(expr, responses, default = default))
        new <- quiet(nf_skip_logic(expr, responses, default = default))
        checked <- checked + 1L
        if (!identical(old, new)) {
          mismatches <- c(mismatches, sprintf("[%s] %s (default=%s): old=%s new=%s",
                                              set_name, expr, default, old, new))
        }
      }
    }
  }
  expect_gt(checked, 900L)
  expect_identical(mismatches, character())
})

test_that("raw values match eval() for every expression both accept", {
  for (responses in response_sets) {
    for (expr in corpus) {
      old <- tryCatch(suppressWarnings(eval(parse(text = expr), envir = responses)),
                      error = function(e) structure("ERROR", class = "nf_err"))
      new <- tryCatch(suppressWarnings(nf_eval_expression(expr, responses)),
                      error = function(e) structure("ERROR", class = "nf_err"))
      expect_identical(new, old, info = expr)
    }
  }
})

test_that("quoted expressions keep working and match eval()", {
  responses <- response_sets$adult_yes
  exprs <- list(quote(age >= 18), quote(consent == "yes" & sex == "2"),
                quote("fever" %in% symptoms), expression(age < 18))
  for (e in exprs) {
    expect_identical(quiet(nf_skip_logic(e, responses)),
                     quiet(legacy_skip_logic(e, responses)))
  }
})

test_that("skip-logic helpers and nf_apply_skip_logic behave as before", {
  responses <- response_sets$adult_yes
  questions <- list(
    q_none = list(),
    q_show = list(skip_logic = nf_skip_rule(show_if = "age >= 18")),
    q_hide = list(skip_logic = nf_skip_rule(hide_if = "consent == 'yes'")),
    q_fn = list(skip_logic = nf_skip_rule(show_if = nf_show_if_in("sex", c("2")))),
    q_all = list(skip_logic = nf_skip_rule(show_if = nf_show_if_all(
      quote(age >= 18), nf_show_if_contains("symptoms", "fever")))),
    q_any = list(skip_logic = nf_skip_rule(show_if = nf_show_if_any(
      quote(age < 18), nf_show_if_equals("consent", "no")))),
    q_bad = list(skip_logic = nf_skip_rule(show_if = "system('true')"))
  )
  res <- quiet(nf_apply_skip_logic(questions, responses))
  expect_identical(res, list(q_none = TRUE, q_show = TRUE, q_hide = FALSE,
                             q_fn = TRUE, q_all = TRUE, q_any = FALSE,
                             q_bad = FALSE))
})

test_that("conditional_required uses the safe evaluator", {
  rules <- list(list(type = "conditional_required", field = "pregnant_weeks",
                     condition = quote(pregnant == "1")))
  expect_false(nf_validate_cross_field(list(pregnant = "1"), rules)$valid)
  expect_true(nf_validate_cross_field(list(pregnant = "0"), rules)$valid)
  # Strings are now accepted too (eval() just returned the string itself).
  rules[[1]]$condition <- "pregnant == '1'"
  expect_false(nf_validate_cross_field(list(pregnant = "1"), rules)$valid)
  # Code in a condition is rejected, never run.
  rules[[1]]$condition <- quote(system("true"))
  expect_error(nf_validate_cross_field(list(pregnant = "1"), rules),
               "Unsupported operation")
})

# ---------------------------------------------------------------------------
# Adversarial inputs: none of these may execute anything.
# ---------------------------------------------------------------------------

test_that("the old implementation really did execute code (regression proof)", {
  sentinel_env <- new.env()
  assign("sentinel_env", sentinel_env, envir = globalenv())
  on.exit(rm("sentinel_env", envir = globalenv()), add = TRUE)
  legacy_skip_logic("assign('hit', TRUE, envir = sentinel_env)", list())
  expect_true(exists("hit", envir = sentinel_env, inherits = FALSE))

  sentinel_env2 <- new.env()
  assign("sentinel_env", sentinel_env2, envir = globalenv())
  expect_true(quiet(nf_skip_logic("assign('hit', TRUE, envir = sentinel_env)",
                                  list(), default = TRUE)))
  expect_false(exists("hit", envir = sentinel_env2, inherits = FALSE))
})

test_that("adversarial conditions are rejected without running code", {
  marker <- tempfile("nf_pwned_")
  m <- gsub("\\\\", "/", marker)
  sentinel_env <- new.env()
  assign("sentinel_env", sentinel_env, envir = globalenv())
  on.exit(rm("sentinel_env", envir = globalenv()), add = TRUE)

  attacks <- c(
    sprintf("system('touch %s')", m),
    sprintf("system2('touch', '%s')", m),
    sprintf("file.create('%s')", m),
    sprintf("writeLines('x', '%s')", m),
    sprintf("base::file.create('%s')", m),
    sprintf("base:::file.create('%s')", m),
    sprintf("`file.create`('%s')", m),
    sprintf("get('file.create')('%s')", m),
    sprintf("match.fun('file.create')('%s')", m),
    sprintf("do.call('file.create', list('%s'))", m),
    sprintf("eval(parse(text = \"file.create('%s')\"))", m),
    sprintf("evalq(file.create('%s'))", m),
    sprintf("age == 1; file.create('%s')", m),
    sprintf("age == 1\nfile.create('%s')", m),
    sprintf("c(file.create('%s'))", m),
    sprintf("is.na(file.create('%s'))", m),
    sprintf("age > 1 && file.create('%s')", m),
    sprintf("(function() file.create('%s'))()", m),
    sprintf("(\\(x) file.create('%s'))(1)", m),
    sprintf("{file.create('%s')}", m),
    sprintf("if (TRUE) file.create('%s')", m),
    sprintf("local(file.create('%s'))", m),
    sprintf("Recall(file.create('%s'))", m),
    sprintf("sapply('%s', file.create)", m),
    sprintf("nchar(file.create('%s'))", m),
    sprintf("tryCatch(file.create('%s'))", m),
    "assign('hit', TRUE, envir = sentinel_env)",
    "sentinel_env$hit <- TRUE",
    "hit <<- TRUE", "hit <- TRUE", "hit = TRUE", "TRUE -> hit", "TRUE ->> hit",
    "Sys.setenv(NF_PWNED = '1')", "options(warn = 2)", "library(utils)",
    "quote(file.create('x'))", "bquote(.(x))", "~ age", "age ~ sex",
    "responses$age > 1", "age[1] > 1", "age[[1]] > 1", "age@x",
    "age %o% 1", "age %>% print", "age:1", "age ^ 2 > 1", "age %% 2 == 0",
    "rep('a', 1e9)", "?age", "function(x) x", "new.env()", "environment()",
    "sys.function()", "parent.frame()", "globalenv()", "q('no')",
    "...", "..1", "c(...)", "c(, 1)",
    paste0(strrep("(", 500), "1", strrep(")", 500)),
    paste(rep("age == 1", 500), collapse = " & ")
  )

  for (attack in attacks) {
    expect_error(nf_parse_expression(attack), info = attack)
    for (default in c(TRUE, FALSE)) {
      expect_identical(quiet(nf_skip_logic(attack, list(age = 30), default = default)),
                       default, info = attack)
    }
  }

  expect_false(file.exists(marker))
  expect_false(exists("hit", envir = sentinel_env, inherits = FALSE))
  expect_false(exists("hit", envir = globalenv(), inherits = FALSE))
  expect_identical(Sys.getenv("NF_PWNED"), "")
})

test_that("quoted language objects are held to the same whitelist", {
  marker <- tempfile("nf_pwned_")
  expect_error(nf_eval_expression(call("file.create", marker), list()),
               "Unsupported operation")
  expect_identical(quiet(nf_skip_logic(call("file.create", marker), list(),
                                       default = FALSE)), FALSE)
  expect_error(nf_eval_expression(expression(1, file.create(marker)), list()))
  f <- nf_show_if_all(call("file.create", marker))
  expect_error(f(list()))
  expect_false(file.exists(marker))
})

test_that("response values are data and are never evaluated", {
  marker <- tempfile("nf_pwned_")
  responses <- list(age = call("file.create", marker),
                    sex = as.name("file.create"),
                    fn = function(...) file.create(marker))
  quiet(nf_skip_logic("is.na(age)", responses))
  quiet(nf_skip_logic("c(age, sex) == 1", responses))
  quiet(nf_skip_logic("length(c(age, fn)) > 0", responses))
  quiet(nf_skip_logic("fn", responses))
  expect_false(file.exists(marker))
})

test_that("non-string and oversized input is rejected", {
  expect_error(nf_parse_expression(c("age > 1", "age < 2")), "single")
  expect_error(nf_parse_expression(NA_character_), "single")
  expect_error(nf_parse_expression(strrep("a", 2001)), "longer")
})

test_that("names are resolved only from responses (documented change)", {
  # The old eval(envir = responses) fell back to the calling frame and the
  # global/base environments, so e.g. `pi`, `letters` or the evaluator's own
  # local variables resolved. Only responses and T/F/Inf/NaN do now.
  expect_true(legacy_skip_logic("pi > 3", list()))
  expect_identical(quiet(nf_skip_logic("pi > 3", list(), default = FALSE)), FALSE)
  expect_true(nf_skip_logic("pi > 3", list(pi = 4)))
  expect_true(nf_skip_logic("T", list()))
  expect_false(nf_skip_logic("T", list(T = FALSE)))
  # Environments work as response containers.
  env <- list2env(list(age = 40))
  expect_true(nf_skip_logic("age > 18", env))
})
