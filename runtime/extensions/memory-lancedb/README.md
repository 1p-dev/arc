# Memory (LanceDB)

Optional plugin: long-term memory with recall and capture, stored in LanceDB.

## What it embeds with, and who pays

It embeds with OpenAI only, on an OpenAI API key connected on the Accounts page that is allowed for Memory search. That key's account pays.

The model is the plugin's own `embedding.model` setting, or the model catalogue's OpenAI embedding default when that is unset. It does not follow the order on Admin > Routing & Models > Other Uses > Memory search: turning a model off there, or ignoring it, does not stop this plugin from using it.

To stop it, switch Memory search off for the OpenAI account on the Accounts page, or disable the plugin.
