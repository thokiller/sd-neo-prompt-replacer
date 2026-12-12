import gradio as gr

import modules.script_callbacks as script_callbacks
import modules.scripts as scripts
import modules.shared as shared


class PromptReplacer(scripts.Script):
    def title(self):
        return "Prompt Replacer"

    def show(self, is_img2img):
        return scripts.AlwaysVisible

    def ui(self, is_img2img):
        tab = "img2img" if is_img2img else "txt2img"

        with gr.Accordion("Prompt Replacer", open=False, elem_id=f"prompt_replacer_accordion_{tab}"):
            # The panel itself is built by javascript/prompt_replacer.js inside this root node,
            # because the rule list is fully dynamic and switches with the active img2img sub-tab.
            gr.HTML(
                f'<div class="prompt-replacer-root" id="prompt_replacer_root_{tab}" data-tab="{tab}">'
                '<div class="prompt-replacer-boot">Loading Prompt Replacer&hellip;</div>'
                "</div>"
            )

        return []


def on_ui_settings():
    section = ("forge_prompt_replacer", "Forge Prompt Replacer")

    shared.opts.add_option(
        "prompt_replacer_auto_apply",
        shared.OptionInfo(
            True,
            "Re-apply enabled rules when a prompt is loaded from outside",
            gr.Checkbox,
            section=section,
        ).info('Covers "Send to img2img/inpaint", infotext paste, styles and API driven prompt changes.'),
    )

    shared.opts.add_option(
        "prompt_replacer_apply_while_typing",
        shared.OptionInfo(
            False,
            "Also re-apply enabled rules while you type in the prompt box",
            gr.Checkbox,
            section=section,
        ).info("Off by default: typing the search text would instantly rewrite itself."),
    )

    shared.opts.add_option(
        "prompt_replacer_switch_scopes",
        shared.OptionInfo(
            True,
            "Swap rule sets when switching between the img2img and Inpaint sub-tabs",
            gr.Checkbox,
            section=section,
        ).info("Reverts the rules of the sub-tab you leave, then applies the rules of the sub-tab you enter."),
    )

    shared.opts.add_option(
        "prompt_replacer_poll_interval",
        shared.OptionInfo(
            250,
            "Prompt watch interval (ms)",
            gr.Slider,
            {"minimum": 100, "maximum": 2000, "step": 50},
            section=section,
        ).info("How often the prompt boxes are checked for incoming changes.").needs_reload_ui(),
    )


script_callbacks.on_ui_settings(on_ui_settings)
